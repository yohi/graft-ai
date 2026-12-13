import {
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  unlink,
  type FileHandle,
} from "node:fs/promises";
import {
  dirname,
  isAbsolute,
  join,
  parse,
  relative,
  resolve,
  sep,
} from "node:path";

const ANALYTICS_CREDENTIALS = [
  "admin_password",
  "migration_password",
  "collector_password",
  "reader_password",
] as const;
const METABASE_CREDENTIALS = ["app_db_password", "reader_password"] as const;

export interface CredentialMigrationOptions {
  analyticsSourceDir: string;
  metabaseSourceDir: string;
  analyticsTargetDir: string;
  metabaseTargetDir: string;
}

export interface CredentialMigrationEntry {
  name: string;
  action: "copy" | "reuse";
}

export interface CredentialMigrationPlan {
  analytics: CredentialMigrationEntry[];
  metabase: CredentialMigrationEntry[];
}

export interface CredentialMigrationResult {
  analytics: Array<{ name: string; action: "copied" | "reused" }>;
  metabase: Array<{ name: string; action: "copied" | "reused" }>;
}

export function formatCredentialMigrationResult(
  result: CredentialMigrationResult,
): string[] {
  const groups: Array<
    [string, CredentialMigrationResult[keyof CredentialMigrationResult]]
  > = Object.entries(result);
  return groups.flatMap(([group, entries]) =>
    entries.map(({ name, action }) => `${group}/${name}: ${action}`),
  );
}

function currentUid(): number | undefined {
  return typeof process.getuid === "function" ? process.getuid() : undefined;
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
      throw new Error("refusing symlink in credential path");
    }
    if (!info.isDirectory()) {
      throw new Error("credential path contains a non-directory component");
    }
  }
}

async function inspectDirectory(
  path: string,
  allowMissing: boolean,
): Promise<boolean> {
  if (!isAbsolute(path) || path.split(sep).includes("..")) {
    throw new Error("credential directories must be absolute safe paths");
  }
  const absolute = resolve(path);
  await assertNoSymlinkComponents(absolute);
  try {
    const info = await lstat(absolute);
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new Error("refusing unsafe credential directory");
    }
    if (currentUid() !== undefined && info.uid !== currentUid()) {
      throw new Error("credential directory is not owned by the current user");
    }
    if ((info.mode & 0o777) !== 0o700) {
      throw new Error("credential directory permissions must be 0700");
    }
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && allowMissing) {
      return false;
    }
    throw error;
  }
}

async function readPrivateCredential(
  directory: string,
  name: string,
  group: "analytics" | "metabase",
): Promise<Buffer> {
  const path = join(directory, name);
  await assertNoSymlinkComponents(dirname(path));
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new Error(`refusing unsafe credential file: ${group}/${name}`);
    }
    if (currentUid() !== undefined && info.uid !== currentUid()) {
      throw new Error(
        `credential file is not owned by the current user: ${group}/${name}`,
      );
    }
    if ((info.mode & 0o777) !== 0o600) {
      throw new Error(
        `credential file permissions must be 0600: ${group}/${name}`,
      );
    }
    const value = await readFile(path);
    if (value.length === 0) {
      throw new Error(`empty credential file: ${group}/${name}`);
    }
    return value;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(`missing source credential: ${group}/${name}`);
    }
    throw error;
  }
}

async function planDirectory(
  sourceDir: string,
  targetDir: string,
  names: readonly string[],
  group: "analytics" | "metabase",
): Promise<CredentialMigrationEntry[]> {
  await inspectDirectory(sourceDir, false);
  const targetExists = await inspectDirectory(targetDir, true);
  const entries: CredentialMigrationEntry[] = [];
  for (const name of names) {
    const source = await readPrivateCredential(sourceDir, name, group);
    if (!targetExists) {
      entries.push({ name, action: "copy" });
      continue;
    }
    let destination;
    try {
      destination = await readPrivateCredential(targetDir, name, group);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        entries.push({ name, action: "copy" });
        continue;
      }
      if (
        error instanceof Error &&
        error.message.startsWith("missing source credential:")
      ) {
        entries.push({ name, action: "copy" });
        continue;
      }
      throw error;
    }
    if (!source.equals(destination)) {
      throw new Error(`existing credential differs: ${group}/${name}`);
    }
    entries.push({ name, action: "reuse" });
  }
  return entries;
}

export async function planCredentialMigration(
  options: CredentialMigrationOptions,
): Promise<CredentialMigrationPlan> {
  const analytics = await planDirectory(
    options.analyticsSourceDir,
    options.analyticsTargetDir,
    ANALYTICS_CREDENTIALS,
    "analytics",
  );
  const metabase = await planDirectory(
    options.metabaseSourceDir,
    options.metabaseTargetDir,
    METABASE_CREDENTIALS,
    "metabase",
  );
  const analyticsReader = await readPrivateCredential(
    options.analyticsSourceDir,
    "reader_password",
    "analytics",
  );
  const metabaseReader = await readPrivateCredential(
    options.metabaseSourceDir,
    "reader_password",
    "metabase",
  );
  if (!analyticsReader.equals(metabaseReader)) {
    throw new Error(
      "Metabase reader credential differs from the active Analytics credential",
    );
  }
  return { analytics, metabase };
}

async function copyCredential(
  sourceDir: string,
  targetDir: string,
  name: string,
  group: "analytics" | "metabase",
): Promise<"copied" | "reused"> {
  const source = await readPrivateCredential(sourceDir, name, group);
  const targetPath = join(targetDir, name);
  let handle: FileHandle | undefined;
  try {
    handle = await open(targetPath, "wx", 0o600);
    await handle.writeFile(source);
    await handle.sync();
    return "copied";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      if (handle) await unlink(targetPath).catch(() => undefined);
      throw error;
    }
    const destination = await readPrivateCredential(targetDir, name, group);
    if (!source.equals(destination)) {
      throw new Error(`existing credential differs: ${group}/${name}`);
    }
    return "reused";
  } finally {
    await handle?.close();
  }
}

export async function applyCredentialMigration(
  options: CredentialMigrationOptions,
): Promise<CredentialMigrationResult> {
  await planCredentialMigration(options);
  for (const directory of [
    options.analyticsTargetDir,
    options.metabaseTargetDir,
  ]) {
    const exists = await inspectDirectory(directory, true);
    if (!exists) await mkdir(directory, { recursive: true, mode: 0o700 });
    const info = await lstat(directory);
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new Error("refusing unsafe credential directory");
    }
    if (currentUid() !== undefined && info.uid !== currentUid()) {
      throw new Error("credential directory is not owned by the current user");
    }
    if ((info.mode & 0o777) !== 0o700) {
      throw new Error("credential directory permissions must be 0700");
    }
  }
  const analytics = [];
  for (const name of ANALYTICS_CREDENTIALS) {
    analytics.push({
      name,
      action: await copyCredential(
        options.analyticsSourceDir,
        options.analyticsTargetDir,
        name,
        "analytics",
      ),
    });
  }
  const metabase = [];
  for (const name of METABASE_CREDENTIALS) {
    metabase.push({
      name,
      action: await copyCredential(
        name === "reader_password"
          ? options.analyticsSourceDir
          : options.metabaseSourceDir,
        options.metabaseTargetDir,
        name,
        "metabase",
      ),
    });
  }
  return { analytics, metabase };
}
