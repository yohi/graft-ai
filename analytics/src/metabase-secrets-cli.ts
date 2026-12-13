import { resolve } from "node:path";
import { prepareMetabaseSecrets } from "./metabase-secrets.js";

const directory = resolve(".metabase-secrets");
const analyticsSecretDirectory =
  process.env["ANALYTICS_SECRET_DIR"] ?? ".secrets";

try {
  const statuses = await prepareMetabaseSecrets(
    directory,
    analyticsSecretDirectory,
  );
  console.log(
    `Metabase credentials ready (application database: ${statuses.appDatabasePassword}, Analytics reader: ${statuses.readerPassword}).`,
  );
} catch (error) {
  const code =
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string"
      ? error.code
      : "invalid_credentials";
  console.error(`Could not prepare Metabase credentials (${code}).`);
  process.exitCode = 1;
}
