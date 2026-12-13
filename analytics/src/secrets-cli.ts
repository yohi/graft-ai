import { resolve } from "node:path";
import { analyticsVolumeExists, ensureSecrets } from "./secrets.js";
import { getSecretDirectory } from "./database.js";

try {
  const directory = resolve(
    process.env["ANALYTICS_SECRET_DIR"] ?? getSecretDirectory(),
  );
  const volumeExists = await analyticsVolumeExists(
    process.env["ANALYTICS_TEST_DATABASE"] === "1"
      ? "graft-ai-analytics-test-pgdata"
      : undefined,
  );
  const statuses = await ensureSecrets(directory, { volumeExists });
  const created = statuses.filter((status) => status === "created").length;
  console.log(
    `Analytics credential files ready (${created} generated; values not displayed).`,
  );
} catch (error) {
  const code =
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string"
      ? error.code
      : "unsafe_or_missing_credentials";
  console.error(`Could not prepare Analytics credentials (${code}).`);
  process.exitCode = 1;
}
