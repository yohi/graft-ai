import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import {
  mkdtemp,
  mkdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("creates private Metabase secrets and preserves existing credentials", async () => {
  const moduleUrl = new URL("../src/metabase-secrets.ts", import.meta.url);
  assert.equal(existsSync(moduleUrl), true);
  if (!existsSync(moduleUrl)) return;
  const { prepareMetabaseSecrets } = await import("../src/metabase-secrets.js");
  const root = await mkdtemp(join(tmpdir(), "graft-ai-metabase-secrets-"));
  const source = join(root, "analytics-secrets");
  const destination = join(root, "metabase-secrets");
  await mkdir(source, { mode: 0o700 });
  await writeFile(join(source, "reader_password"), "reader-test-secret\n", {
    mode: 0o600,
  });

  try {
    const created = await prepareMetabaseSecrets(destination, source);
    assert.equal(created.appDatabasePassword, "created");
    assert.equal(created.readerPassword, "created");

    const appPasswordPath = join(destination, "app_db_password");
    const readerPasswordPath = join(destination, "reader_password");
    const appPassword = (await readFile(appPasswordPath, "utf8")).trim();
    assert.match(appPassword, /^[a-f0-9]{96}$/);
    assert.equal(
      await readFile(readerPasswordPath, "utf8"),
      "reader-test-secret\n",
    );
    assert.equal((await stat(destination)).mode & 0o777, 0o700);
    assert.equal((await stat(appPasswordPath)).mode & 0o777, 0o600);
    assert.equal((await stat(readerPasswordPath)).mode & 0o777, 0o600);

    const unchanged = await prepareMetabaseSecrets(destination, source);
    assert.equal(unchanged.appDatabasePassword, "existing");
    assert.equal(unchanged.readerPassword, "existing");
    assert.equal(await readFile(appPasswordPath, "utf8"), `${appPassword}\n`);
    assert.equal(
      await readFile(join(source, "reader_password"), "utf8"),
      "reader-test-secret\n",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("refuses symlinked Metabase secret directories and files", async () => {
  const moduleUrl = new URL("../src/metabase-secrets.ts", import.meta.url);
  assert.equal(existsSync(moduleUrl), true);
  if (!existsSync(moduleUrl)) return;
  const { prepareMetabaseSecrets } = await import("../src/metabase-secrets.js");
  const root = await mkdtemp(join(tmpdir(), "graft-ai-metabase-secrets-"));
  const source = join(root, "analytics-secrets");
  const destination = join(root, "metabase-secrets");
  const linkedDirectory = join(root, "linked-secrets");
  await mkdir(source, { mode: 0o700 });
  await writeFile(join(source, "reader_password"), "reader-test-secret\n", {
    mode: 0o600,
  });

  try {
    await symlink(source, linkedDirectory);
    await assert.rejects(
      prepareMetabaseSecrets(linkedDirectory, source),
      /refusing symlinked credential directory/,
    );

    await mkdir(destination, { mode: 0o700 });
    await symlink(
      join(source, "reader_password"),
      join(destination, "app_db_password"),
    );
    await assert.rejects(
      prepareMetabaseSecrets(destination, source),
      /refusing non-regular credential path: app_db_password/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
