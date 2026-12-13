import assert from "node:assert/strict";
import test from "node:test";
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

function changed(
  identity: ComposeIdentity,
  key: keyof ComposeIdentity,
  value: string,
): ComposeIdentity {
  return { ...identity, [key]: value };
}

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
