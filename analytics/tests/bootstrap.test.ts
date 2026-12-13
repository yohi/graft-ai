import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { bootstrapRoles } from "../src/bootstrap.js";
import type { DatabaseRole } from "../src/database.js";
import type { Pool } from "pg";

function makePool(existing: string[]): { pool: Pool; statements: string[] } {
  const statements: string[] = [];
  const client = {
    async query(sql: string, values?: unknown[]) {
      statements.push(sql);
      if (sql.startsWith("SELECT rolname FROM pg_roles")) {
        return {
          rows: existing.map((rolname) => ({ rolname })),
          rowCount: existing.length,
        };
      }
      if (sql.startsWith("SELECT format(")) {
        return {
          rows: [{ statement: `CREATE ROLE ${String(values?.[0])}` }],
          rowCount: 1,
        };
      }
      if (sql.startsWith("SELECT 1 FROM pg_roles")) {
        return {
          rows: existing.includes(String(values?.[0])) ? [{}] : [],
          rowCount: existing.includes(String(values?.[0])) ? 1 : 0,
        };
      }
      return { rows: [], rowCount: 1 };
    },
    release() {},
  };
  return {
    pool: {
      async connect() {
        return client;
      },
    } as unknown as Pool,
    statements,
  };
}

test("does not alter existing role passwords and verifies their credentials first", async () => {
  const previousSecretDirectory = process.env["ANALYTICS_SECRET_DIR"];
  const directory = await mkdtemp(join(tmpdir(), "graft-ai-bootstrap-"));
  for (const filename of [
    "migration_password",
    "collector_password",
    "reader_password",
  ]) {
    await writeFile(join(directory, filename), "test-only-password\n", {
      mode: 0o600,
    });
  }
  const verifyCalls: DatabaseRole[] = [];
  const observedIdentities: unknown[] = [];
  const identity = {
    database: "graft_analytics",
    address: "192.0.2.25",
    port: 5432,
  };
  const { pool, statements } = makePool([
    "analytics_migrator",
    "analytics_collector",
    "analytics_reader",
  ]);
  process.env["ANALYTICS_SECRET_DIR"] = directory;
  try {
    await bootstrapRoles(
      pool,
      async (role, actualIdentity) => {
        verifyCalls.push(role);
        observedIdentities.push(actualIdentity);
      },
      async () => identity,
      async (actualIdentity) => {
        observedIdentities.push(actualIdentity);
      },
    );
    assert.deepEqual(verifyCalls, ["migrator", "collector", "reader"]);
    assert.deepEqual(observedIdentities, [
      identity,
      identity,
      identity,
      identity,
    ]);
    assert.equal(
      statements.some((sql) => sql.startsWith("ALTER ROLE")),
      false,
    );
    assert.equal(
      statements.some((sql) => sql.startsWith("CREATE ROLE")),
      false,
    );
  } finally {
    if (previousSecretDirectory === undefined)
      delete process.env["ANALYTICS_SECRET_DIR"];
    else process.env["ANALYTICS_SECRET_DIR"] = previousSecretDirectory;
    await rm(directory, { recursive: true });
  }
});

test("refuses an incomplete existing role set before issuing role DDL", async () => {
  const { pool, statements } = makePool(["analytics_reader"]);
  await assert.rejects(
    bootstrapRoles(
      pool,
      async () => {},
      async () => undefined,
      async () => {},
    ),
    /incomplete role set/,
  );
  assert.equal(
    statements.some((sql) => sql.startsWith("CREATE ROLE")),
    false,
  );
  assert.ok(statements.includes("ROLLBACK"));
});

test("refuses an existing role credential mismatch before role DDL", async () => {
  const previousSecretDirectory = process.env["ANALYTICS_SECRET_DIR"];
  const directory = await mkdtemp(join(tmpdir(), "graft-ai-bootstrap-"));
  for (const filename of [
    "migration_password",
    "collector_password",
    "reader_password",
  ]) {
    await writeFile(join(directory, filename), "test-only-password\n", {
      mode: 0o600,
    });
  }
  process.env["ANALYTICS_SECRET_DIR"] = directory;
  const { pool, statements } = makePool([
    "analytics_migrator",
    "analytics_collector",
    "analytics_reader",
  ]);
  await assert.rejects(
    bootstrapRoles(
      pool,
      async (role) => {
        if (role === "reader") throw new Error("authentication failed");
      },
      async () => undefined,
      async () => {},
    ),
    /authentication failed/,
  );
  assert.equal(
    statements.some((sql) => sql.startsWith("CREATE ROLE")),
    false,
  );
  assert.ok(statements.includes("ROLLBACK"));
  if (previousSecretDirectory === undefined)
    delete process.env["ANALYTICS_SECRET_DIR"];
  else process.env["ANALYTICS_SECRET_DIR"] = previousSecretDirectory;
  await rm(directory, { recursive: true });
});

test("refuses a database identity mismatch before role authentication or DDL", async () => {
  const { pool, statements } = makePool([
    "analytics_migrator",
    "analytics_collector",
    "analytics_reader",
  ]);
  const checks: string[] = [];

  await assert.rejects(
    bootstrapRoles(
      pool,
      async () => {
        checks.push("role");
      },
      async () => {
        checks.push("identity");
        throw new Error("Analytics database identity mismatch");
      },
    ),
    /database identity mismatch/,
  );

  assert.deepEqual(checks, ["identity"]);
  assert.equal(
    statements.some(
      (sql) =>
        sql.startsWith("CREATE ROLE") ||
        sql.startsWith("ALTER ROLE") ||
        sql.startsWith("CREATE SCHEMA"),
    ),
    false,
  );
});
