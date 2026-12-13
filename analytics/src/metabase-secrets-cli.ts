import { resolve } from "node:path";
import { homedir } from "node:os";
import {
  metabaseVolumeExists,
  prepareMetabaseSecrets,
} from "./metabase-secrets.js";

const directory = resolve(
  process.env["METABASE_SECRET_DIR"] ??
    resolve(
      process.env["XDG_CONFIG_HOME"] ?? resolve(homedir(), ".config"),
      "graft-ai",
      "metabase",
    ),
);
const analyticsSecretDirectory =
  process.env["ANALYTICS_SECRET_DIR"] ??
  resolve(
    process.env["XDG_CONFIG_HOME"] ?? resolve(homedir(), ".config"),
    "graft-ai",
    "analytics",
  );

try {
  const volumeExists = await metabaseVolumeExists();
  const statuses = await prepareMetabaseSecrets(
    directory,
    analyticsSecretDirectory,
    { volumeExists },
  );
  console.log(
    `Metabase credentials ready (application database: ${statuses.appDatabasePassword}, Analytics reader: ${statuses.readerPassword}).`,
  );
} catch (error) {
  const code =
    error instanceof Error &&
    error.message.includes("existing Metabase volume requires")
      ? "existing_volume_secret_missing"
      : typeof error === "object" &&
          error !== null &&
          "code" in error &&
          typeof error.code === "string"
        ? error.code
        : "invalid_credentials";
  console.error(`Could not prepare Metabase credentials (${code}).`);
  if (error instanceof Error && error.message.includes("METABASE_SECRET_DIR")) {
    console.error(
      "Stop without starting Compose. Point METABASE_SECRET_DIR at the directory containing this volume's existing app_db_password.",
    );
  }
  process.exitCode = 1;
}
