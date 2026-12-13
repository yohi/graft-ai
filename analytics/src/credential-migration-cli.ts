import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { promisify } from "node:util";
import {
  applyCredentialMigration,
  formatCredentialMigrationResult,
  planCredentialMigration,
  type CredentialMigrationOptions,
} from "./credential-migration.js";

const execFileAsync = promisify(execFile);
const ANALYTICS_CONTAINER = "graft-ai-analytics-postgres-1";
const METABASE_DB_CONTAINER = "graft-ai-metabase-metabase-postgres-1";

function defaultDirectory(name: "analytics" | "metabase"): string {
  return resolve(
    process.env["XDG_CONFIG_HOME"] ?? resolve(homedir(), ".config"),
    "graft-ai",
    name,
  );
}

async function inspectContainer(
  container: string,
  project: string,
  service: string,
  sourceDirectory: string,
  expectedConfigFile: string,
): Promise<Array<{ Name: string; Destination: string; Source: string }>> {
  const [labelsOutput, stateOutput, mountsOutput] = await Promise.all([
    execFileAsync(
      "docker",
      [
        "inspect",
        "--format",
        '{{index .Config.Labels "com.docker.compose.project"}}|{{index .Config.Labels "com.docker.compose.service"}}|{{index .Config.Labels "com.docker.compose.project.config_files"}}',
        container,
      ],
      { encoding: "utf8" },
    ),
    execFileAsync(
      "docker",
      ["inspect", "--format", "{{.State.Status}}", container],
      { encoding: "utf8" },
    ),
    execFileAsync(
      "docker",
      ["inspect", "--format", "{{json .Mounts}}", container],
      { encoding: "utf8" },
    ),
  ]);
  const [actualProject, actualService, configFiles] = labelsOutput.stdout
    .trim()
    .split("|");
  const configPaths = configFiles?.split(",") ?? [];
  if (
    actualProject !== project ||
    actualService !== service ||
    configPaths.length !== 1 ||
    dirname(configPaths[0]!) !== dirname(resolve(sourceDirectory)) ||
    basename(configPaths[0]!) !== expectedConfigFile
  ) {
    throw new Error(`unexpected Compose identity for ${service}`);
  }
  if (stateOutput.stdout.trim() !== "running") {
    throw new Error(`Compose service is not running: ${service}`);
  }
  return JSON.parse(mountsOutput.stdout) as Array<{
    Name: string;
    Destination: string;
    Source: string;
  }>;
}

async function assertRunningSources(
  options: CredentialMigrationOptions,
): Promise<void> {
  const [analyticsMounts, metabaseMounts] = await Promise.all([
    inspectContainer(
      ANALYTICS_CONTAINER,
      "graft-ai-analytics",
      "postgres",
      options.analyticsSourceDir,
      "docker-compose.yaml",
    ),
    inspectContainer(
      METABASE_DB_CONTAINER,
      "graft-ai-metabase",
      "metabase-postgres",
      options.metabaseSourceDir,
      "docker-compose.metabase.yaml",
    ),
  ]);
  const analyticsData = analyticsMounts.find(
    ({ Destination }) => Destination === "/var/lib/postgresql/data",
  );
  const analyticsSecret = analyticsMounts.find(
    ({ Destination }) =>
      Destination === "/run/secrets/analytics_admin_password",
  );
  const metabaseData = metabaseMounts.find(
    ({ Destination }) => Destination === "/var/lib/postgresql/data",
  );
  const metabaseSecret = metabaseMounts.find(
    ({ Destination }) =>
      Destination === "/run/secrets/metabase_app_db_password",
  );
  if (
    analyticsData?.Name !== "graft-ai-analytics-pgdata" ||
    metabaseData?.Name !== "graft-ai-metabase-app-pgdata"
  ) {
    throw new Error(
      "running Compose volumes do not match the expected identities",
    );
  }
  if (
    !analyticsSecret?.Source ||
    dirname(analyticsSecret.Source) !== resolve(options.analyticsSourceDir) ||
    !metabaseSecret?.Source ||
    dirname(metabaseSecret.Source) !== resolve(options.metabaseSourceDir)
  ) {
    throw new Error(
      "credential source paths do not match running Compose mounts",
    );
  }
}

function getOptions(): CredentialMigrationOptions {
  const analyticsSourceDir = process.env["ANALYTICS_SOURCE_SECRET_DIR"];
  const metabaseSourceDir = process.env["METABASE_SOURCE_SECRET_DIR"];
  if (!analyticsSourceDir || !metabaseSourceDir) {
    throw new Error(
      "set ANALYTICS_SOURCE_SECRET_DIR and METABASE_SOURCE_SECRET_DIR to the active Compose credential directories",
    );
  }
  return {
    analyticsSourceDir: resolve(analyticsSourceDir),
    metabaseSourceDir: resolve(metabaseSourceDir),
    analyticsTargetDir: resolve(
      process.env["ANALYTICS_SECRET_DIR"] ?? defaultDirectory("analytics"),
    ),
    metabaseTargetDir: resolve(
      process.env["METABASE_SECRET_DIR"] ?? defaultDirectory("metabase"),
    ),
  };
}

function reportPlan(
  plan: Awaited<ReturnType<typeof planCredentialMigration>>,
): void {
  for (const [group, entries] of Object.entries(plan)) {
    for (const { name, action } of entries) {
      console.log(`${group}/${name}: ${action}`);
    }
  }
}

const command = process.argv[2];
try {
  if (command !== "plan" && command !== "apply") {
    throw new Error("supported credential operations are plan and apply");
  }
  const options = getOptions();
  await assertRunningSources(options);
  if (command === "plan") {
    reportPlan(await planCredentialMigration(options));
  } else {
    for (const line of formatCredentialMigrationResult(
      await applyCredentialMigration(options),
    )) {
      console.log(line);
    }
    console.log(
      "Credential copies verified byte-for-byte; source files retained.",
    );
  }
} catch (error) {
  const code =
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string"
      ? error.code
      : "preflight_failed";
  const reason = error instanceof Error ? error.message : "unknown error";
  console.error(`Credential migration stopped (${code}: ${reason}).`);
  process.exitCode = 1;
}
