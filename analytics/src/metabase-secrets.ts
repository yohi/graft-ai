import { randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  type FileHandle,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
export const METABASE_VOLUME_NAME = "graft-ai-metabase-app-pgdata";

export type MetabaseSecretStatus = "created" | "existing";

export interface MetabaseSecretStatuses {
  appDatabasePassword: MetabaseSecretStatus;
  readerPassword: MetabaseSecretStatus;
}

export async function metabaseVolumeExists(
  volumeName = METABASE_VOLUME_NAME,
): Promise<boolean> {
  const { stdout } = await execFileAsync(
    "docker",
    ["volume", "ls", "--format", "{{.Name}}"],
    { encoding: "utf8" },
  );
  const names = stdout.trim().split("\n").filter(Boolean);
  return names.includes(volumeName);
}

async function assertRegularCredential(
  path: string,
  name: string,
): Promise<void> {
  const info = await lstat(path);
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new Error(`refusing non-regular credential path: ${name}`);
  }
  if (typeof process.getuid === "function" && info.uid !== process.getuid()) {
    throw new Error(
      `credential file is not owned by the current user: ${name}`,
    );
  }
  const value = await readFile(path);
  if (value.length === 0) throw new Error(`empty credential file: ${name}`);
}

async function writeNewSecret(
  path: string,
  value: Buffer,
  name: string,
): Promise<MetabaseSecretStatus> {
  let handle: FileHandle | undefined;
  try {
    handle = await open(path, "wx", 0o600);
    await handle.writeFile(value);
    return "created";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    await assertRegularCredential(path, name);
    await chmod(path, 0o600);
    return "existing";
  } finally {
    await handle?.close();
  }
}

export async function prepareMetabaseSecrets(
  directory: string,
  analyticsSecretDirectory: string,
  options: { volumeExists: boolean },
): Promise<MetabaseSecretStatuses> {
  const secretsDirectory = resolve(directory);
  const appDatabasePasswordPath = join(secretsDirectory, "app_db_password");
  let appDatabasePasswordExists = false;
  try {
    await assertRegularCredential(appDatabasePasswordPath, "app_db_password");
    appDatabasePasswordExists = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (options.volumeExists && !appDatabasePasswordExists) {
    throw new Error(
      "existing Metabase volume requires its existing app_db_password; set METABASE_SECRET_DIR to the matching secret directory",
    );
  }

  const sourceDirectory = resolve(analyticsSecretDirectory);
  const sourceInfo = await lstat(sourceDirectory);
  if (sourceInfo.isSymbolicLink() || !sourceInfo.isDirectory()) {
    throw new Error("refusing symlinked Analytics credential directory");
  }
  if (
    typeof process.getuid === "function" &&
    sourceInfo.uid !== process.getuid()
  ) {
    throw new Error(
      "Analytics credential directory is not owned by the current user",
    );
  }
  const sourceReaderPassword = join(sourceDirectory, "reader_password");
  await assertRegularCredential(sourceReaderPassword, "reader_password");
  const readerPassword = await readFile(sourceReaderPassword);

  await mkdir(secretsDirectory, { recursive: true, mode: 0o700 });
  const directoryInfo = await lstat(secretsDirectory);
  if (directoryInfo.isSymbolicLink() || !directoryInfo.isDirectory()) {
    throw new Error("refusing symlinked credential directory");
  }
  if (
    typeof process.getuid === "function" &&
    directoryInfo.uid !== process.getuid()
  ) {
    throw new Error(
      "Metabase credential directory is not owned by the current user",
    );
  }
  await chmod(secretsDirectory, 0o700);

  const appDatabasePassword = appDatabasePasswordExists
    ? "existing"
    : await writeNewSecret(
        appDatabasePasswordPath,
        Buffer.from(`${randomBytes(48).toString("hex")}\n`),
        "app_db_password",
      );
  if (appDatabasePasswordExists) {
    await chmod(appDatabasePasswordPath, 0o600);
  }
  const copiedReaderPassword = await writeNewSecret(
    join(secretsDirectory, "reader_password"),
    readerPassword,
    "reader_password",
  );
  const copiedReaderValue = await readFile(
    join(secretsDirectory, "reader_password"),
  );
  if (!copiedReaderValue.equals(readerPassword)) {
    throw new Error(
      "reader_password differs; verify the Analytics credential and explicitly repair the Metabase copy",
    );
  }
  await chmod(join(secretsDirectory, "reader_password"), 0o600);

  return {
    appDatabasePassword,
    readerPassword: copiedReaderPassword,
  };
}
