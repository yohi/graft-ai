import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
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

test("refuses a symlinked credentials directory without touching its target", async () => {
  const workspace = await mkdtemp(
    join(tmpdir(), "graft-ai-analytics-secrets-link-"),
  );
  const target = join(workspace, "existing-credentials");
  const alias = join(workspace, "test-credentials");
  try {
    await mkdir(target, { mode: 0o755 });
    await writeFile(join(target, "admin_password"), "existing\n", {
      mode: 0o644,
    });
    await symlink(target, alias, "dir");

    await assert.rejects(
      ensureSecrets(alias),
      /refusing symlinked credential directory/,
    );
    assert.equal((await stat(target)).mode & 0o777, 0o755);
    assert.deepEqual(await readdir(target), ["admin_password"]);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("fails closed when the Analytics volume exists and any credential is missing", async () => {
  const directory = await mkdtemp(
    join(tmpdir(), "graft-ai-analytics-existing-volume-"),
  );
  try {
    await assert.rejects(
      ensureSecrets(directory, { volumeExists: true }),
      /existing Analytics volume requires all credential files/,
    );
    assert.deepEqual(await readdir(directory), []);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("uses the XDG config directory unless explicitly overridden", async () => {
  const previousXdg = process.env["XDG_CONFIG_HOME"];
  const previousSecretDir = process.env["ANALYTICS_SECRET_DIR"];
  try {
    process.env["XDG_CONFIG_HOME"] = "/tmp/graft-ai-xdg";
    delete process.env["ANALYTICS_SECRET_DIR"];
    const { getSecretDirectory } = await import("../src/database.js");
    assert.equal(getSecretDirectory(), "/tmp/graft-ai-xdg/graft-ai/analytics");
    process.env["ANALYTICS_SECRET_DIR"] = "/tmp/explicit-analytics";
    assert.equal(getSecretDirectory(), "/tmp/explicit-analytics");
  } finally {
    if (previousXdg === undefined) delete process.env["XDG_CONFIG_HOME"];
    else process.env["XDG_CONFIG_HOME"] = previousXdg;
    if (previousSecretDir === undefined)
      delete process.env["ANALYTICS_SECRET_DIR"];
    else process.env["ANALYTICS_SECRET_DIR"] = previousSecretDir;
  }
});
