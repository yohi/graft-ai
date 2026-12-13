import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  applyCredentialMigration,
  formatCredentialMigrationResult,
  planCredentialMigration,
  type CredentialMigrationOptions,
} from "../src/credential-migration.js";

test("formats credential apply results without changing copied/reused status", () => {
  assert.deepEqual(
    formatCredentialMigrationResult({
      analytics: [{ name: "reader_password", action: "copied" }],
      metabase: [{ name: "app_db_password", action: "reused" }],
    }),
    ["analytics/reader_password: copied", "metabase/app_db_password: reused"],
  );
});

const credentialNames = [
  "admin_password",
  "migration_password",
  "collector_password",
  "reader_password",
];

async function createCredentials(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  for (const name of credentialNames) {
    await writeFile(join(directory, name), `${name}-value\n`, { mode: 0o600 });
  }
}

async function createMigration(
  root: string,
): Promise<CredentialMigrationOptions> {
  const analyticsSourceDir = join(root, "source-analytics");
  const metabaseSourceDir = join(root, "source-metabase");
  await createCredentials(analyticsSourceDir);
  await mkdir(metabaseSourceDir, { mode: 0o700 });
  await writeFile(join(metabaseSourceDir, "app_db_password"), "app-value\n", {
    mode: 0o600,
  });
  await writeFile(
    join(metabaseSourceDir, "reader_password"),
    "reader_password-value\n",
    { mode: 0o600 },
  );
  return {
    analyticsSourceDir,
    metabaseSourceDir,
    analyticsTargetDir: join(root, "target", "analytics"),
    metabaseTargetDir: join(root, "target", "metabase"),
  };
}

test("plan reports credential copies without creating destination files", async () => {
  const root = await mkdtemp(join(tmpdir(), "graft-ai-credential-plan-"));
  try {
    const options = await createMigration(root);
    const plan = await planCredentialMigration(options);
    assert.equal(plan.analytics.length, 4);
    assert.equal(plan.metabase.length, 2);
    assert.ok(plan.analytics.every(({ action }) => action === "copy"));
    assert.ok(plan.metabase.every(({ action }) => action === "copy"));
    await assert.rejects(stat(options.analyticsTargetDir), { code: "ENOENT" });
    await assert.rejects(stat(options.metabaseTargetDir), { code: "ENOENT" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("apply copies byte-identical credentials and preserves every source", async () => {
  const root = await mkdtemp(join(tmpdir(), "graft-ai-credential-copy-"));
  try {
    const options = await createMigration(root);
    const result = await applyCredentialMigration(options);
    assert.ok(result.analytics.every(({ action }) => action === "copied"));
    assert.ok(result.metabase.every(({ action }) => action === "copied"));
    for (const name of credentialNames) {
      assert.deepEqual(
        await readFile(join(options.analyticsSourceDir, name)),
        await readFile(join(options.analyticsTargetDir, name)),
      );
    }
    for (const name of ["app_db_password", "reader_password"]) {
      assert.deepEqual(
        await readFile(join(options.metabaseSourceDir, name)),
        await readFile(join(options.metabaseTargetDir, name)),
      );
    }
    assert.equal((await stat(options.analyticsTargetDir)).mode & 0o777, 0o700);
    assert.equal((await stat(options.metabaseTargetDir)).mode & 0o777, 0o700);
    assert.equal(
      (await stat(join(options.analyticsTargetDir, "reader_password"))).mode &
        0o777,
      0o600,
    );
    assert.deepEqual(
      await applyCredentialMigration(options).then((migration) =>
        [...migration.analytics, ...migration.metabase].map(
          ({ action }) => action,
        ),
      ),
      Array(6).fill("reused"),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("refuses mismatched existing credentials without overwriting either side", async () => {
  const root = await mkdtemp(join(tmpdir(), "graft-ai-credential-conflict-"));
  try {
    const options = await createMigration(root);
    await mkdir(options.analyticsTargetDir, { recursive: true, mode: 0o700 });
    await writeFile(
      join(options.analyticsTargetDir, "reader_password"),
      "different-value\n",
      { mode: 0o600 },
    );
    await assert.rejects(
      applyCredentialMigration(options),
      /existing credential differs: analytics\/reader_password/,
    );
    assert.equal(
      await readFile(
        join(options.analyticsTargetDir, "reader_password"),
        "utf8",
      ),
      "different-value\n",
    );
    assert.equal(
      await readFile(
        join(options.analyticsSourceDir, "reader_password"),
        "utf8",
      ),
      "reader_password-value\n",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects an inconsistent existing Metabase reader copy", async () => {
  const root = await mkdtemp(join(tmpdir(), "graft-ai-reader-conflict-"));
  try {
    const options = await createMigration(root);
    await writeFile(
      join(options.metabaseSourceDir, "reader_password"),
      "different-reader-value\n",
      { mode: 0o600 },
    );
    await assert.rejects(
      planCredentialMigration(options),
      /Metabase reader credential differs from the active Analytics credential/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects symlinked source credential files", async () => {
  const root = await mkdtemp(join(tmpdir(), "graft-ai-credential-symlink-"));
  try {
    const options = await createMigration(root);
    const actual = join(root, "actual-secret");
    await writeFile(actual, "secret\n", { mode: 0o600 });
    await rm(join(options.analyticsSourceDir, "reader_password"));
    await symlink(actual, join(options.analyticsSourceDir, "reader_password"));
    await assert.rejects(
      planCredentialMigration(options),
      /refusing unsafe credential file: analytics\/reader_password/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
