import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { prepareMetabaseCliInvocation } from "../scripts/metabase-cli-with-key.mjs";

test("validates a private regular key file and passes its value only in child environment", async () => {
  const root = await mkdtemp(join(tmpdir(), "graft-ai-metabase-key-"));
  const secretDirectory = join(root, "metabase");
  const secretPath = join(secretDirectory, "api_key");
  await mkdir(secretDirectory, { mode: 0o700 });
  await writeFile(secretPath, "key-value-for-test\n", { mode: 0o600 });

  try {
    const invocation = await prepareMetabaseCliInvocation(
      secretPath,
      ["plan"],
      { PATH: "/usr/bin", METABASE_API_KEY: "stale-value" },
    );
    assert.equal(invocation.args.at(-1), "plan");
    assert.equal(invocation.args.includes("key-value-for-test"), false);
    assert.equal(
      invocation.env.METABASE_API_KEY,
      "key-value-for-test",
    );
    assert.equal(
      invocation.env.METABASE_API_KEY === "stale-value",
      false,
    );
    assert.equal(invocation.env.PATH, "/usr/bin");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects non-private, symlinked, and non-regular API key files", async () => {
  const root = await mkdtemp(join(tmpdir(), "graft-ai-metabase-key-"));
  const keyPath = join(root, "api_key");
  const targetPath = join(root, "target");
  await writeFile(keyPath, "key-value-for-test\n", { mode: 0o644 });
  await writeFile(targetPath, "key-value-for-test\n", { mode: 0o600 });

  try {
    await assert.rejects(
      prepareMetabaseCliInvocation(keyPath, ["plan"], {}),
      /permissions must be 0600/,
    );
    await rm(keyPath);
    await symlink(targetPath, keyPath);
    await assert.rejects(
      prepareMetabaseCliInvocation(keyPath, ["plan"], {}),
      /regular, non-symlink file/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
