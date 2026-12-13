import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Pool, PoolClient } from "pg";

const MIGRATION_PATTERN = /^(\d{3})_[a-z0-9_-]+\.sql$/;

export function sortMigrationFiles(fileNames: readonly string[]): string[] {
  const migrations = fileNames.flatMap((fileName) => {
    const match = MIGRATION_PATTERN.exec(fileName);
    return match ? [{ fileName, version: match[1]! }] : [];
  });
  const versions = new Set<string>();
  for (const migration of migrations) {
    if (versions.has(migration.version)) {
      throw new Error(`duplicate migration version: ${migration.version}`);
    }
    versions.add(migration.version);
  }
  return migrations
    .sort((left, right) => left.version.localeCompare(right.version))
    .map(({ fileName }) => fileName);
}

async function inTransaction<T>(
  client: PoolClient,
  callback: () => Promise<T>,
): Promise<T> {
  await client.query("BEGIN");
  try {
    const result = await callback();
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

export async function applyMigrations(
  pool: Pool,
  directory: string,
): Promise<string[]> {
  const files = sortMigrationFiles(await readdir(directory));
  const client = await pool.connect();
  try {
    await client.query(
      "CREATE TABLE IF NOT EXISTS analytics.schema_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
    );
    const applied: string[] = [];
    for (const fileName of files) {
      const version = MIGRATION_PATTERN.exec(fileName)?.[1];
      if (!version) continue;
      await inTransaction(client, async () => {
        const existing = await client.query(
          "SELECT 1 FROM analytics.schema_migrations WHERE version = $1",
          [version],
        );
        if (existing.rowCount) return;
        const sql = await readFile(join(directory, fileName), "utf8");
        await client.query(sql);
        await client.query(
          "INSERT INTO analytics.schema_migrations (version) VALUES ($1)",
          [version],
        );
        applied.push(version);
      });
    }
    return applied;
  } finally {
    client.release();
  }
}
