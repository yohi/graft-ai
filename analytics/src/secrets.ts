import { randomBytes } from "node:crypto";
import {
  chmod,
  mkdir,
  open,
  lstat,
  readFile,
  unlink,
  type FileHandle,
} from "node:fs/promises";
import { execFile } from "node:child_process";
import { join, parse, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
export const ANALYTICS_VOLUME_NAME = "graft-ai-analytics-pgdata";

const SECRET_FILES = [
  "admin_password",
  "migration_password",
  "collector_password",
  "reader_password",
] as const;

export type SecretFileStatus = "created" | "existing";

export interface EnsureSecretsOptions {
  volumeExists?: boolean;
}

export async function analyticsVolumeExists(
  volumeName = ANALYTICS_VOLUME_NAME,
): Promise<boolean> {
  const { stdout } = await execFileAsync(
    "docker",
    ["volume", "ls", "--format", "{{.Name}}"],
    { encoding: "utf8" },
  );
  return stdout.split(/\r?\n/).includes(volumeName);
}

async function assertNoSymlinkComponents(path: string): Promise<void> {
  const absolute = resolve(path);
  const root = parse(absolute).root;
  let current = root;
  for (const component of relative(root, absolute).split(sep).filter(Boolean)) {
    current = join(current, component);
    let info;
    try {
      info = await lstat(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    if (info.isSymbolicLink()) {
      throw new Error("refusing symlinked credential directory");
    }
    if (!info.isDirectory()) {
      throw new Error("credential path contains a non-directory component");
    }
  }
}

export async function ensureSecrets(
  directory: string,
  options: EnsureSecretsOptions = {},
): Promise<SecretFileStatus[]> {
  const secretsDirectory = resolve(directory);
  await assertNoSymlinkComponents(secretsDirectory);
  if (options.volumeExists) {
    try {
      await lstat(secretsDirectory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new Error(
          "existing Analytics volume requires all credential files in its credential directory",
        );
      }
      throw error;
    }
  } else {
    await mkdir(secretsDirectory, { recursive: true, mode: 0o700 });
  }
  const directoryInfo = await lstat(secretsDirectory);
  if (directoryInfo.isSymbolicLink() || !directoryInfo.isDirectory()) {
    throw new Error("refusing symlinked credential directory");
  }
  if (
    typeof process.getuid === "function" &&
    directoryInfo.uid !== process.getuid()
  ) {
    throw new Error("credential directory is not owned by the current user");
  }
  await chmod(secretsDirectory, 0o700);

  const existing = new Map<string, Buffer>();

  for (const name of SECRET_FILES) {
    const path = join(secretsDirectory, name);
    try {
      const info = await lstat(path);
      if (info.isSymbolicLink() || !info.isFile()) {
        throw new Error(`refusing non-regular credential path: ${name}`);
      }
      const secret = await readFile(path);
      if (secret.length === 0)
        throw new Error(`empty credential file: ${name}`);
      if (
        typeof process.getuid === "function" &&
        info.uid !== process.getuid()
      ) {
        throw new Error(
          `credential file is not owned by the current user: ${name}`,
        );
      }
      existing.set(name, secret);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      if (options.volumeExists) {
        throw new Error(
          `existing Analytics volume requires all credential files; missing ${name}`,
        );
      }
    }
  }

  const missing = SECRET_FILES.filter((name) => !existing.has(name));
  if (options.volumeExists && missing.length > 0) {
    throw new Error(
      `existing Analytics volume requires all credential files; missing ${missing[0]}`,
    );
  }
  for (const name of existing.keys()) {
    await chmod(join(secretsDirectory, name), 0o600);
  }
  const generated = new Map(
    missing.map((name) => [
      name,
      Buffer.from(`${randomBytes(48).toString("hex")}\n`, "utf8"),
    ]),
  );
  const createdPaths: string[] = [];
  try {
    for (const name of missing) {
      const path = join(secretsDirectory, name);
      let handle: FileHandle | undefined;
      try {
        handle = await open(path, "wx", 0o600);
        await handle.writeFile(generated.get(name)!);
        createdPaths.push(path);
      } finally {
        await handle?.close();
      }
    }
  } catch (error) {
    await Promise.all(
      createdPaths.map(async (path) => {
        const info = await lstat(path).catch(() => undefined);
        if (info?.isFile() && !info.isSymbolicLink()) {
          const contents = await readFile(path);
          const name = SECRET_FILES.find(
            (candidate) => join(secretsDirectory, candidate) === path,
          );
          const generatedSecret = name ? generated.get(name) : undefined;
          if (generatedSecret && contents.equals(generatedSecret)) {
            await unlink(path);
          }
        }
      }),
    );
    throw error;
  }
  const statuses = SECRET_FILES.map((name) =>
    existing.has(name) ? "existing" : "created",
  );
  return statuses;
}
