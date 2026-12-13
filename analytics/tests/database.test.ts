import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createPool } from "../src/database.js";

test("rejects an Analytics test run without an explicit isolated database target", async () => {
  const keys = [
    "ANALYTICS_TEST_DATABASE",
    "ANALYTICS_DB_HOST",
    "ANALYTICS_DB_PORT",
    "ANALYTICS_DB_NAME",
    "ANALYTICS_SECRET_DIR",
  ] as const;
  const original = new Map(keys.map((key) => [key, process.env[key]] as const));
  try {
    process.env["ANALYTICS_TEST_DATABASE"] = "1";
    delete process.env["ANALYTICS_DB_HOST"];
    delete process.env["ANALYTICS_DB_PORT"];
    delete process.env["ANALYTICS_DB_NAME"];
    process.env["ANALYTICS_SECRET_DIR"] =
      "/tmp/opencode/analytics-test-no-credentials";

    await assert.rejects(createPool("reader"), /isolated test database/);
  } finally {
    for (const [key, value] of original) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("keeps the Analytics integration target isolated from the live Compose stack", async () => {
  const [liveCompose, testCompose, makefile] = await Promise.all([
    readFile(new URL("../docker-compose.yaml", import.meta.url), "utf8"),
    readFile(new URL("../docker-compose.test.yaml", import.meta.url), "utf8"),
    readFile(new URL("../../Makefile", import.meta.url), "utf8"),
  ]);

  assert.match(
    makefile,
    /ANALYTICS_TEST_COMPOSE = docker compose .*graft-ai-analytics-test/,
  );
  assert.match(makefile, /-f analytics\/docker-compose\.test\.yaml/);
  assert.match(makefile, /analytics-test-down:[\s\S]*? stop postgres/);
  assert.match(testCompose, /name: graft-ai-analytics-test/);
  assert.match(testCompose, /127\.0\.0\.1:55433:5432/);
  assert.match(testCompose, /file: \.\/\.secrets-test\/admin_password/);
  assert.match(testCompose, /name: graft-ai-analytics-test-pgdata/);
  assert.match(testCompose, /name: graft-ai-analytics-test-internal/);
  assert.doesNotMatch(testCompose, /graft-ai-analytics-pgdata/);
  assert.doesNotMatch(testCompose, /graft-ai-analytics-internal/);
  assert.notEqual(testCompose, liveCompose);
});

test("rejects the live Analytics database target before reading its credentials", async () => {
  const keys = [
    "ANALYTICS_TEST_DATABASE",
    "ANALYTICS_DB_HOST",
    "ANALYTICS_DB_PORT",
    "ANALYTICS_DB_NAME",
    "ANALYTICS_SECRET_DIR",
  ] as const;
  const original = new Map(keys.map((key) => [key, process.env[key]] as const));
  try {
    process.env["ANALYTICS_TEST_DATABASE"] = "1";
    process.env["ANALYTICS_DB_HOST"] = "127.0.0.1";
    process.env["ANALYTICS_DB_PORT"] = "55432";
    process.env["ANALYTICS_DB_NAME"] = "graft_analytics";
    process.env["ANALYTICS_SECRET_DIR"] =
      "/tmp/opencode/analytics-live-guard-no-credentials";

    await assert.rejects(createPool("reader"), /isolated test database/);
  } finally {
    for (const [key, value] of original) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
