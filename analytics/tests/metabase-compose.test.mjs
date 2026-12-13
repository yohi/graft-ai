import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";

const composeFile = new URL("../docker-compose.metabase.yaml", import.meta.url);
const composePath = composeFile.pathname;

function loadComposeConfig() {
  const result = spawnSync(
    "docker",
    ["compose", "-f", composePath, "config", "--format", "json"],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        METABASE_SECRET_DIR: "/isolated/test/metabase-secrets",
      },
    },
  );
  assert.equal(
    result.status,
    0,
    `docker compose config failed:\n${result.stderr}`,
  );
  return JSON.parse(result.stdout);
}

test("Metabase is an optional isolated Compose stack", () => {
  assert.equal(existsSync(composeFile), true);
  const config = loadComposeConfig();
  const services = config.services;

  assert.deepEqual(Object.keys(services).sort(), [
    "metabase",
    "metabase-postgres",
  ]);
  assert.equal(
    services.metabase.image,
    "metabase/metabase:v0.61.2@sha256:913602cabde0de51a5178c2fa548e13fce6bf8dd473bd9cac2164b3bb8c5a1f8",
  );
  assert.equal(
    services["metabase-postgres"].image,
    "postgres:16.11@sha256:468e1f126ca5af849799cda06ac9b03d8090aae9fa5163408b3e8da44fad0702",
  );
  assert.deepEqual(services.metabase.ports, [
    {
      mode: "ingress",
      host_ip: "127.0.0.1",
      published: "3001",
      target: 3000,
      protocol: "tcp",
    },
  ]);
  assert.deepEqual(config.networks.analytics.external, true);
  assert.equal(config.networks.analytics.name, "graft-ai-analytics-internal");
  assert.equal(config.networks["metabase-internal"].internal, true);
  assert.equal(
    config.volumes["metabase-app-data"].name,
    "graft-ai-metabase-app-pgdata",
  );
  assert.equal(
    config.secrets.metabase_app_db_password.file,
    "/isolated/test/metabase-secrets/app_db_password",
  );
  assert.equal(services["metabase-postgres"].ports, undefined);
  assert.equal(services["metabase-postgres"].networks.analytics, undefined);

  const makefile = readFileSync(
    new URL("../../Makefile", import.meta.url),
    "utf8",
  );
  const gitignore = readFileSync(
    new URL("../../.gitignore", import.meta.url),
    "utf8",
  );
  assert.match(gitignore, /^analytics\/\.metabase-secrets\/$/m);
  for (const target of ["up", "down", "status", "setup"]) {
    assert.match(makefile, new RegExp(`^analytics-metabase-${target}:`, "m"));
  }
  assert.match(
    makefile,
    /ANALYTICS_METABASE_COMPOSE = ANALYTICS_SECRET_DIR=.*METABASE_SECRET_DIR=.*docker compose .*graft-ai-metabase/,
  );
  assert.match(
    makefile,
    /analytics-metabase-up:[\s\S]*?\$\(ANALYTICS_METABASE_COMPOSE\) up -d/,
  );
  assert.match(makefile, /METABASE_SECRET_DIR=.*npm run metabase:secrets/);
  assert.match(
    makefile,
    /ANALYTICS_METABASE_COMPOSE = ANALYTICS_SECRET_DIR=.*METABASE_SECRET_DIR=.*docker compose/,
  );
  assert.doesNotMatch(makefile, /analytics-metabase-up: analytics-up/);
});

test("Analytics Compose receives the same explicit XDG credential directory as Make", () => {
  const result = spawnSync(
    "docker",
    [
      "compose",
      "--project-directory",
      new URL("..", import.meta.url).pathname,
      "--project-name",
      "graft-ai-analytics-contract-test",
      "-f",
      new URL("../docker-compose.yaml", import.meta.url).pathname,
      "config",
      "--format",
      "json",
    ],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        ANALYTICS_SECRET_DIR: "/isolated/test/analytics-secrets",
      },
    },
  );
  assert.equal(
    result.status,
    0,
    `docker compose config failed:\n${result.stderr}`,
  );
  const config = JSON.parse(result.stdout);
  assert.equal(
    config.secrets.analytics_admin_password.file,
    "/isolated/test/analytics-secrets/admin_password",
  );
});
