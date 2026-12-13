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
    const created = await prepareMetabaseSecrets(destination, source, {
      volumeExists: false,
    });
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

    const unchanged = await prepareMetabaseSecrets(destination, source, {
      volumeExists: false,
    });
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
      prepareMetabaseSecrets(linkedDirectory, source, {
        volumeExists: false,
      }),
      /refusing symlinked credential directory/,
    );

    await mkdir(destination, { mode: 0o700 });
    await symlink(
      join(source, "reader_password"),
      join(destination, "app_db_password"),
    );
    await assert.rejects(
      prepareMetabaseSecrets(destination, source, {
        volumeExists: false,
      }),
      /refusing non-regular credential path: app_db_password/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("does not generate an application password when the Metabase volume exists", async () => {
  const { prepareMetabaseSecrets } = await import("../src/metabase-secrets.js");
  const root = await mkdtemp(join(tmpdir(), "graft-ai-metabase-secrets-"));
  const source = join(root, "analytics-secrets");
  const destination = join(root, "shared-metabase-secrets");
  await mkdir(source, { mode: 0o700 });
  await writeFile(join(source, "reader_password"), "reader-test-secret\n", {
    mode: 0o600,
  });

  try {
    await assert.rejects(
      prepareMetabaseSecrets(destination, source, { volumeExists: true }),
      /existing Metabase volume requires its existing app_db_password/,
    );
    assert.equal(existsSync(join(destination, "app_db_password")), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("reuses one explicit Metabase secret directory from separate worktree inputs", async () => {
  const { prepareMetabaseSecrets } = await import("../src/metabase-secrets.js");
  const root = await mkdtemp(join(tmpdir(), "graft-ai-metabase-worktrees-"));
  const firstSource = join(root, "worktree-one", "analytics-secrets");
  const secondSource = join(root, "worktree-two", "analytics-secrets");
  const sharedSecrets = join(root, "shared", "metabase-secrets");
  await mkdir(firstSource, { recursive: true, mode: 0o700 });
  await mkdir(secondSource, { recursive: true, mode: 0o700 });
  await writeFile(
    join(firstSource, "reader_password"),
    "reader-test-secret\n",
    {
      mode: 0o600,
    },
  );
  await writeFile(
    join(secondSource, "reader_password"),
    "reader-test-secret\n",
    { mode: 0o600 },
  );

  try {
    const first = await prepareMetabaseSecrets(sharedSecrets, firstSource, {
      volumeExists: false,
    });
    const appPassword = await readFile(
      join(sharedSecrets, "app_db_password"),
      "utf8",
    );
    const second = await prepareMetabaseSecrets(sharedSecrets, secondSource, {
      volumeExists: true,
    });

    assert.equal(first.appDatabasePassword, "created");
    assert.equal(second.appDatabasePassword, "existing");
    assert.equal(second.readerPassword, "existing");
    assert.equal(
      await readFile(join(sharedSecrets, "app_db_password"), "utf8"),
      appPassword,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects a stale Metabase reader copy without overwriting either credential", async () => {
  const { prepareMetabaseSecrets } = await import("../src/metabase-secrets.js");
  const root = await mkdtemp(join(tmpdir(), "graft-ai-metabase-secrets-"));
  const source = join(root, "analytics-secrets");
  const destination = join(root, "metabase-secrets");
  await mkdir(source, { mode: 0o700 });
  await mkdir(destination, { mode: 0o700 });
  await writeFile(join(source, "reader_password"), "new-reader-secret\n", {
    mode: 0o600,
  });
  await writeFile(
    join(destination, "app_db_password"),
    "existing-app-secret\n",
    {
      mode: 0o600,
    },
  );
  await writeFile(join(destination, "reader_password"), "old-reader-secret\n", {
    mode: 0o600,
  });

  try {
    await assert.rejects(
      prepareMetabaseSecrets(destination, source, { volumeExists: true }),
      /reader_password differs; verify the Analytics credential and explicitly repair the Metabase copy/,
    );
    assert.equal(
      await readFile(join(destination, "reader_password"), "utf8"),
      "old-reader-secret\n",
    );
    assert.equal(
      await readFile(join(destination, "app_db_password"), "utf8"),
      "existing-app-secret\n",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
