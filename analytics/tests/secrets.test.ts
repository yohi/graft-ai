import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ensureSecrets } from "../src/secrets.js";

test("creates four private database passwords without returning their values", async () => {
  const directory = await mkdtemp(
    join(tmpdir(), "graft-ai-analytics-secrets-"),
  );
  try {
    const result = await ensureSecrets(directory);
    assert.deepEqual(result, ["created", "created", "created", "created"]);
    for (const name of [
      "admin_password",
      "migration_password",
      "collector_password",
      "reader_password",
    ]) {
      const info = await stat(join(directory, name));
      assert.equal(info.mode & 0o777, 0o600);
      assert.match(
        await readFile(join(directory, name), "utf8"),
        /^[a-f0-9]{96}\n$/,
      );
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("preserves already-existing secrets when setup is repeated", async () => {
  const directory = await mkdtemp(
    join(tmpdir(), "graft-ai-analytics-secrets-"),
  );
  try {
    await ensureSecrets(directory);
    const before = await readFile(join(directory, "reader_password"), "utf8");
    const result = await ensureSecrets(directory);
    assert.deepEqual(result, ["existing", "existing", "existing", "existing"]);
    assert.equal(
      await readFile(join(directory, "reader_password"), "utf8"),
      before,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
