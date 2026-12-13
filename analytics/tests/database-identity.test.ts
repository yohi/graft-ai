import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import * as databaseIdentity from "../src/database-identity.js";

type ComposeIdentity = {
  composeFile: string;
  project: string;
  volumeName: string;
  networkName: string;
};

type ComposeValidator = (
  composeFile: string,
  project: string,
  volumeName: string,
  networkName: string,
) => void;

type ComposeFileResolver = (
  testDatabase: boolean,
  configuredComposeFile?: string,
) => string;

type AdminCredentialIdentity = {
  secretName: string;
  containerPath: string;
};

const productionIdentity: ComposeIdentity = {
  composeFile: "docker-compose.yaml",
  project: "graft-ai-analytics",
  volumeName: "graft-ai-analytics-pgdata",
  networkName: "graft-ai-analytics-internal",
};

const testIdentity: ComposeIdentity = {
  composeFile: "docker-compose.test.yaml",
  project: "graft-ai-analytics-test",
  volumeName: "graft-ai-analytics-test-pgdata",
  networkName: "graft-ai-analytics-test-internal",
};

function withTestMode<T>(testMode: boolean, callback: () => T): T {
  const previous = process.env["ANALYTICS_TEST_DATABASE"];
  if (testMode) process.env["ANALYTICS_TEST_DATABASE"] = "1";
  else delete process.env["ANALYTICS_TEST_DATABASE"];

  try {
    return callback();
  } finally {
    if (previous === undefined) delete process.env["ANALYTICS_TEST_DATABASE"];
    else process.env["ANALYTICS_TEST_DATABASE"] = previous;
  }
}

function validate(identity: ComposeIdentity): void {
  const validator = (databaseIdentity as Record<string, unknown>)[
    "assertAnalyticsComposeConfiguration"
  ];
  assert.equal(
    typeof validator,
    "function",
    "identity validator must be exported",
  );
  (validator as ComposeValidator)(
    identity.composeFile,
    identity.project,
    identity.volumeName,
    identity.networkName,
  );
}

function resolveComposeFile(
  testDatabase: boolean,
  configuredComposeFile?: string,
): string {
  const resolver = (databaseIdentity as Record<string, unknown>)[
    "resolveAnalyticsComposeFile"
  ];
  assert.equal(
    typeof resolver,
    "function",
    "compose file resolver must be exported",
  );
  return (resolver as ComposeFileResolver)(testDatabase, configuredComposeFile);
}

function resolveAdminCredential(
  testDatabase: boolean,
): AdminCredentialIdentity {
  const resolver = (databaseIdentity as Record<string, unknown>)[
    "analyticsAdminCredentialIdentity"
  ];
  assert.equal(
    typeof resolver,
    "function",
    "admin credential identity resolver must be exported",
  );
  return (resolver as (testDatabase: boolean) => AdminCredentialIdentity)(
    testDatabase,
  );
}

function changed(
  identity: ComposeIdentity,
  key: keyof ComposeIdentity,
  value: string,
): ComposeIdentity {
  return { ...identity, [key]: value };
}

test("selects the test Compose file by default in test mode", () => {
  assert.equal(
    resolveComposeFile(true),
    fileURLToPath(new URL("../docker-compose.test.yaml", import.meta.url)),
  );
});

test("selects the production Compose file by default outside test mode", () => {
  assert.equal(
    resolveComposeFile(false),
    fileURLToPath(new URL("../docker-compose.yaml", import.meta.url)),
  );
});

test("preserves an explicitly configured Compose file", () => {
  const configuredComposeFile = fileURLToPath(
    new URL("../docker-compose.yaml", import.meta.url),
  );
  assert.equal(
    resolveComposeFile(true, configuredComposeFile),
    configuredComposeFile,
  );
});

test("selects the test admin credential secret and mount path", () => {
  assert.deepEqual(resolveAdminCredential(true), {
    secretName: "analytics_test_admin_password",
    containerPath: "/run/secrets/analytics_test_admin_password",
  });
});

test("selects the production admin credential secret and mount path", () => {
  assert.deepEqual(resolveAdminCredential(false), {
    secretName: "analytics_admin_password",
    containerPath: "/run/secrets/analytics_admin_password",
  });
});

test("accepts the canonical Analytics production Compose identity", () => {
  withTestMode(false, () => {
    assert.doesNotThrow(() => validate(productionIdentity));
  });
});

test("accepts the canonical isolated Analytics test Compose identity", () => {
  withTestMode(true, () => {
    assert.doesNotThrow(() => validate(testIdentity));
  });
});

test("test mode rejects production and unexpected Compose identities", () => {
  withTestMode(true, () => {
    for (const identity of [
      productionIdentity,
      changed(testIdentity, "composeFile", "docker-compose.other.yaml"),
      changed(testIdentity, "project", "graft-ai-analytics-other"),
      changed(testIdentity, "volumeName", "graft-ai-analytics-other-pgdata"),
      changed(testIdentity, "networkName", "graft-ai-analytics-other-internal"),
    ]) {
      assert.throws(
        () => validate(identity),
        /unexpected Analytics Compose configuration/,
      );
    }
  });
});

test("production mode rejects test and unexpected Compose identities", () => {
  withTestMode(false, () => {
    for (const identity of [
      testIdentity,
      changed(productionIdentity, "composeFile", "docker-compose.other.yaml"),
      changed(productionIdentity, "project", "graft-ai-analytics-other"),
      changed(
        productionIdentity,
        "volumeName",
        "graft-ai-analytics-other-pgdata",
      ),
      changed(
        productionIdentity,
        "networkName",
        "graft-ai-analytics-other-internal",
      ),
    ]) {
      assert.throws(
        () => validate(identity),
        /unexpected Analytics Compose configuration/,
      );
    }
  });
});
