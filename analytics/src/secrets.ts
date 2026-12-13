import { randomBytes } from "node:crypto";
import { chmod, mkdir, open, lstat, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

const SECRET_FILES = [
  "admin_password",
  "migration_password",
  "collector_password",
  "reader_password",
] as const;

export type SecretFileStatus = "created" | "existing";

export async function ensureSecrets(
  directory: string,
): Promise<SecretFileStatus[]> {
  const secretsDirectory = resolve(directory);
  await mkdir(secretsDirectory, { recursive: true, mode: 0o700 });
  const directoryInfo = await lstat(secretsDirectory);
  if (directoryInfo.isSymbolicLink() || !directoryInfo.isDirectory()) {
    throw new Error("refusing symlinked credential directory");
  }
  await chmod(secretsDirectory, 0o700);
  const statuses: SecretFileStatus[] = [];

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
      await chmod(path, 0o600);
      statuses.push("existing");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const handle = await open(path, "wx", 0o600);
      try {
        await handle.writeFile(`${randomBytes(48).toString("hex")}\n`, "utf8");
      } finally {
        await handle.close();
      }
      statuses.push("created");
    }
  }
  return statuses;
}
