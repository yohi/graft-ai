import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Pool, PoolClient } from "pg";
import {
  createAdminPool,
  createPool,
  getSecretDirectory,
  type DatabaseRole,
} from "./database.js";
import {
  verifyAnalyticsDatabaseIdentity,
  type AnalyticsDatabaseIdentity,
} from "./database-identity.js";

const roles = [
  ["analytics_migrator", "migration_password"],
  ["analytics_collector", "collector_password"],
  ["analytics_reader", "reader_password"],
] as const;

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string"
    ? error.code
    : undefined;
}

async function assertPasswordAuthentication(
  createConnectionPool: (password?: string) => Promise<Pool>,
): Promise<void> {
  const password = randomBytes(32).toString("hex");
  const negativePool = await createConnectionPool(password);
  let accepted = false;
  try {
    try {
      const client = await negativePool.connect();
      client.release();
      accepted = true;
    } catch (error) {
      if (errorCode(error) === "28P01") return;
      throw new Error(
        "PostgreSQL password authentication could not be verified",
      );
    }
  } finally {
    await negativePool.end();
  }
  if (accepted) {
    throw new Error("PostgreSQL accepted an invalid password");
  }
}

async function authenticateExistingRole(
  role: DatabaseRole,
  expectedIdentity?: AnalyticsDatabaseIdentity,
): Promise<void> {
  const rolePool = await createPool(role);
  try {
    const client = await rolePool.connect();
    try {
      const result = await client.query<{
        database: string;
        user: string;
        address: string | null;
        port: number | null;
      }>(
        "SELECT current_database() AS database, current_user AS user, host(inet_server_addr()) AS address, inet_server_port() AS port",
      );
      const identity = result.rows[0];
      if (
        !identity ||
        identity.database !== expectedIdentity?.database ||
        identity.user !== `analytics_${role}` ||
        identity.address !== expectedIdentity?.address ||
        identity.port !== expectedIdentity?.port
      ) {
        throw new Error("database identity mismatch");
      }
    } finally {
      client.release();
    }
  } catch {
    throw new Error(`Analytics ${role} credential could not be verified`);
  } finally {
    await rolePool.end();
  }
  await assertPasswordAuthentication((password) => createPool(role, password));
}

async function authenticateAdminPassword(
  expectedIdentity: AnalyticsDatabaseIdentity | undefined,
): Promise<void> {
  if (!expectedIdentity) {
    throw new Error("Analytics admin database identity could not be verified");
  }
  const adminPool = await createAdminPool();
  try {
    const client = await adminPool.connect();
    try {
      const result = await client.query<{
        database: string;
        user: string;
        address: string | null;
        port: number | null;
      }>(
        "SELECT current_database() AS database, current_user AS user, host(inet_server_addr()) AS address, inet_server_port() AS port",
      );
      const identity = result.rows[0];
      if (
        !identity ||
        identity.database !== expectedIdentity.database ||
        identity.user !== "graft_admin" ||
        identity.address !== expectedIdentity.address ||
        identity.port !== expectedIdentity.port
      ) {
        throw new Error("database identity mismatch");
      }
    } finally {
      client.release();
    }
  } catch {
    throw new Error("Analytics admin credential could not be verified");
  } finally {
    await adminPool.end();
  }
  await assertPasswordAuthentication((password) => createAdminPool(password));
}

export async function bootstrapRoles(
  pool: Pool,
  verifyRole: (
    role: DatabaseRole,
    identity?: AnalyticsDatabaseIdentity,
  ) => Promise<void> = authenticateExistingRole,
  verifyIdentity: (
    client: PoolClient,
  ) => Promise<
    AnalyticsDatabaseIdentity | undefined
  > = verifyAnalyticsDatabaseIdentity,
  verifyAdminPassword: (
    identity: AnalyticsDatabaseIdentity | undefined,
  ) => Promise<void> = authenticateAdminPassword,
): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const identity = await verifyIdentity(client);
    await verifyAdminPassword(identity);
    const existingRoles = await client.query<{ rolname: string }>(
      "SELECT rolname FROM pg_roles WHERE rolname = ANY($1::text[])",
      [roles.map(([role]) => role)],
    );
    if (
      existingRoles.rowCount !== 0 &&
      existingRoles.rowCount !== roles.length
    ) {
      throw new Error(
        "existing Analytics database has an incomplete role set; refusing bootstrap",
      );
    }
    if (existingRoles.rowCount === roles.length) {
      for (const [role] of roles) {
        await verifyRole(
          role.slice("analytics_".length) as DatabaseRole,
          identity,
        );
      }
    }
    for (const [role, passwordFile] of roles) {
      const password = (
        await readFile(resolve(getSecretDirectory(), passwordFile), "utf8")
      ).trim();
      if (!password) throw new Error("Analytics database credential is empty");
      const ddl = await client.query<{ statement: string }>(
        "SELECT format('CREATE ROLE %I LOGIN PASSWORD %L', $1::text, $2::text) AS statement",
        [role, password],
      );
      const exists = await client.query(
        "SELECT 1 FROM pg_roles WHERE rolname = $1",
        [role],
      );
      const statement = ddl.rows[0]?.statement;
      if (!statement) throw new Error("Could not prepare database role");
      if (!existingRoles.rowCount) await client.query(statement);
      else if (!exists.rowCount)
        throw new Error("existing Analytics role disappeared during bootstrap");
    }
    await client.query(
      "CREATE SCHEMA IF NOT EXISTS analytics AUTHORIZATION analytics_migrator",
    );
    await client.query("ALTER SCHEMA analytics OWNER TO analytics_migrator");
    await client.query(
      "GRANT USAGE ON SCHEMA analytics TO analytics_collector, analytics_reader",
    );
    await client.query(
      "GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA analytics TO analytics_collector",
    );
    await client.query(
      "GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA analytics TO analytics_collector",
    );
    await client.query(
      "GRANT SELECT ON ALL TABLES IN SCHEMA analytics TO analytics_reader",
    );
    await client.query(
      "ALTER DEFAULT PRIVILEGES FOR ROLE analytics_migrator IN SCHEMA analytics GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO analytics_collector",
    );
    await client.query(
      "ALTER DEFAULT PRIVILEGES FOR ROLE analytics_migrator IN SCHEMA analytics GRANT USAGE, SELECT ON SEQUENCES TO analytics_collector",
    );
    await client.query(
      "ALTER DEFAULT PRIVILEGES FOR ROLE analytics_migrator IN SCHEMA analytics GRANT SELECT ON TABLES TO analytics_reader",
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
