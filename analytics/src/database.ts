import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";

export type DatabaseRole = "migrator" | "collector" | "reader";

const ROLE_CREDENTIAL_FILES: Record<DatabaseRole, string> = {
  migrator: "migration_password",
  collector: "collector_password",
  reader: "reader_password",
};

const defaultSecretDirectory = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../.secrets",
);

export function getSecretDirectory(): string {
  return process.env["ANALYTICS_SECRET_DIR"] ?? defaultSecretDirectory;
}

async function createPoolFor(
  user: string,
  passwordFile: string,
): Promise<Pool> {
  const password = (
    await readFile(resolve(getSecretDirectory(), passwordFile), "utf8")
  ).trim();
  if (!password) throw new Error("Analytics database credential is empty");
  return new Pool({
    host: process.env["ANALYTICS_DB_HOST"] ?? "127.0.0.1",
    port: Number(process.env["ANALYTICS_DB_PORT"] ?? "55432"),
    database: "graft_analytics",
    user,
    password,
    max: 5,
    connectionTimeoutMillis: 5_000,
    statement_timeout: 15_000,
    application_name: `graft-ai-analytics-${user}`,
  });
}

export function createPool(role: DatabaseRole): Promise<Pool> {
  return createPoolFor(`analytics_${role}`, ROLE_CREDENTIAL_FILES[role]);
}

export function createAdminPool(): Promise<Pool> {
  return createPoolFor("graft_admin", "admin_password");
}
