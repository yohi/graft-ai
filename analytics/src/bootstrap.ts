import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Pool } from "pg";
import { getSecretDirectory } from "./database.js";

const roles = [
  ["analytics_migrator", "migration_password"],
  ["analytics_collector", "collector_password"],
  ["analytics_reader", "reader_password"],
] as const;

export async function bootstrapRoles(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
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
      await client.query(
        exists.rowCount
          ? statement.replace("CREATE ROLE", "ALTER ROLE")
          : statement,
      );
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
