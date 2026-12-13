import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { Pool } from "pg";

export type DatabaseRole = "migrator" | "collector" | "reader";

const ROLE_CREDENTIAL_FILES: Record<DatabaseRole, string> = {
  migrator: "migration_password",
  collector: "collector_password",
  reader: "reader_password",
};

const defaultConfigDirectory = resolve(
  process.env["XDG_CONFIG_HOME"] ?? resolve(homedir(), ".config"),
);
const defaultSecretDirectory = resolve(
  defaultConfigDirectory,
  "graft-ai",
  "analytics",
);

export function getSecretDirectory(): string {
  return process.env["ANALYTICS_SECRET_DIR"] ?? defaultSecretDirectory;
}

function assertIsolatedTestTarget(): void {
  if (process.env["ANALYTICS_TEST_DATABASE"] !== "1") return;
  const host = process.env["ANALYTICS_DB_HOST"] ?? "127.0.0.1";
  const port = process.env["ANALYTICS_DB_PORT"] ?? "55432";
  const database = process.env["ANALYTICS_DB_NAME"] ?? "graft_analytics";
  const secretDirectory = resolve(getSecretDirectory());
  if (
    host !== "127.0.0.1" ||
    port !== "55433" ||
    database !== "graft_analytics_test" ||
    secretDirectory === defaultSecretDirectory
  ) {
    throw new Error(
      "Analytics integration tests require the isolated test database at 127.0.0.1:55433/graft_analytics_test and separate credentials",
    );
  }
}

async function createPoolFor(
  user: string,
  passwordFile: string,
  passwordOverride?: string,
): Promise<Pool> {
  assertIsolatedTestTarget();
  const password =
    passwordOverride ??
    (
      await readFile(resolve(getSecretDirectory(), passwordFile), "utf8")
    ).trim();
  if (!password) throw new Error("Analytics database credential is empty");
  return new Pool({
    host: process.env["ANALYTICS_DB_HOST"] ?? "127.0.0.1",
    port: Number(process.env["ANALYTICS_DB_PORT"] ?? "55432"),
    database: process.env["ANALYTICS_DB_NAME"] ?? "graft_analytics",
    user,
    password,
    max: 5,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 15_000,
    ssl: false,
    application_name: `graft-ai-analytics-${user}`,
  });
}

export function createPool(
  role: DatabaseRole,
  passwordOverride?: string,
): Promise<Pool> {
  return createPoolFor(
    `analytics_${role}`,
    ROLE_CREDENTIAL_FILES[role],
    passwordOverride,
  );
}

export function createAdminPool(passwordOverride?: string): Promise<Pool> {
  return createPoolFor("graft_admin", "admin_password", passwordOverride);
}
