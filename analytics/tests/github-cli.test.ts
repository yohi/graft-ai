import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readGitHubToken } from "../src/github-collector.js";

test("reads the GitHub token from an explicitly configured CLI path", async () => {
  const directory = await mkdtemp(join(tmpdir(), "graft-ai-gh-"));
  const executable = join(directory, "gh");
  try {
    await writeFile(executable, "#!/bin/sh\nprintf 'synthetic-token\\n'\n");
    await chmod(executable, 0o700);

    assert.equal(readGitHubToken(executable) === "synthetic-token", true);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("rejects a relative GitHub CLI path", () => {
  assert.throws(
    () => readGitHubToken("gh"),
    /GitHub CLI authentication is unavailable/,
  );
});
