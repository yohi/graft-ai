import { randomBytes } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  type FileHandle,
} from "node:fs/promises";
import { join, resolve } from "node:path";

export type MetabaseSecretStatus = "created" | "existing";

export interface MetabaseSecretStatuses {
  appDatabasePassword: MetabaseSecretStatus;
  readerPassword: MetabaseSecretStatus;
}

async function assertRegularCredential(
  path: string,
  name: string,
): Promise<void> {
  const info = await lstat(path);
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new Error(`refusing non-regular credential path: ${name}`);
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
): Promise<MetabaseSecretStatuses> {
  const sourceDirectory = resolve(analyticsSecretDirectory);
  const sourceInfo = await lstat(sourceDirectory);
  if (sourceInfo.isSymbolicLink() || !sourceInfo.isDirectory()) {
    throw new Error("refusing symlinked Analytics credential directory");
  }
  const sourceReaderPassword = join(sourceDirectory, "reader_password");
  await assertRegularCredential(sourceReaderPassword, "reader_password");
  const readerPassword = await readFile(sourceReaderPassword);

  const secretsDirectory = resolve(directory);
  await mkdir(secretsDirectory, { recursive: true, mode: 0o700 });
  const directoryInfo = await lstat(secretsDirectory);
  if (directoryInfo.isSymbolicLink() || !directoryInfo.isDirectory()) {
    throw new Error("refusing symlinked credential directory");
  }
  await chmod(secretsDirectory, 0o700);

  const appDatabasePassword = await writeNewSecret(
    join(secretsDirectory, "app_db_password"),
    Buffer.from(`${randomBytes(48).toString("hex")}\n`),
    "app_db_password",
  );
  const copiedReaderPassword = await writeNewSecret(
    join(secretsDirectory, "reader_password"),
    readerPassword,
    "reader_password",
  );
  await chmod(join(secretsDirectory, "reader_password"), 0o600);

  return {
    appDatabasePassword,
    readerPassword: copiedReaderPassword,
  };
}
