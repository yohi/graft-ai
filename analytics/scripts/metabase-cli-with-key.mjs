import { execFileSync } from "node:child_process";
import { lstat, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const ANALYTICS_DIRECTORY = resolve(dirname(SCRIPT_PATH), "..");

export async function prepareMetabaseCliInvocation(
  secretPath,
  cliArguments,
  parentEnvironment = process.env,
) {
  const path = resolve(secretPath);
  const directoryInfo = await lstat(dirname(path));
  if (
    directoryInfo.isSymbolicLink() ||
    !directoryInfo.isDirectory() ||
    (typeof process.getuid === "function" &&
      directoryInfo.uid !== process.getuid()) ||
    (directoryInfo.mode & 0o777) !== 0o700
  ) {
    throw new Error("Metabase API key directory must be an owned 0700 directory");
  }
  const fileInfo = await lstat(path);
  if (
    fileInfo.isSymbolicLink() ||
    !fileInfo.isFile() ||
    (typeof process.getuid === "function" && fileInfo.uid !== process.getuid())
  ) {
    throw new Error("Metabase API key must be an owned, regular, non-symlink file");
  }
  if ((fileInfo.mode & 0o777) !== 0o600) {
    throw new Error("Metabase API key file permissions must be 0600");
  }
  const key = (await readFile(path, "utf8")).trim();
  if (!key || /[\r\n\0]/.test(key)) {
    throw new Error("Metabase API key file is empty or malformed");
  }
  return {
    args: [
      "--import",
      "tsx",
      "src/metabase-setup-cli.ts",
      ...cliArguments,
    ],
    env: { ...parentEnvironment, METABASE_API_KEY: key },
  };
}

async function main() {
  const xdgConfigHome =
    process.env["XDG_CONFIG_HOME"] ?? join(homedir(), ".config");
  const secretDirectory =
    process.env["METABASE_SECRET_DIR"] ??
    join(xdgConfigHome, "graft-ai", "metabase");
  const invocation = await prepareMetabaseCliInvocation(
    join(secretDirectory, "api_key"),
    process.argv.slice(2),
  );
  execFileSync(process.execPath, invocation.args, {
    cwd: ANALYTICS_DIRECTORY,
    env: invocation.env,
    stdio: "inherit",
  });
}

if (process.argv[1] && resolve(process.argv[1]) === SCRIPT_PATH) {
  try {
    await main();
  } catch (error) {
    const code =
      typeof error === "object" &&
      error !== null &&
      "status" in error &&
      typeof error.status === "number"
        ? error.status
        : 1;
    if (error instanceof Error && error.message.startsWith("Metabase API key")) {
      console.error(error.message);
    } else if (
      error instanceof Error &&
      error.message.startsWith("Metabase API")
    ) {
      console.error(error.message);
    } else {
      console.error("Metabase CLI failed; secret values were not displayed.");
    }
    process.exitCode = code;
  }
}
