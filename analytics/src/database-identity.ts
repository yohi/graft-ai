import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { PoolClient } from "pg";
import { getSecretDirectory } from "./database.js";
import { ANALYTICS_VOLUME_NAME } from "./secrets.js";

const execFileAsync = promisify(execFile);
const defaultComposeFile = fileURLToPath(
  new URL("../docker-compose.yaml", import.meta.url),
);
const testComposeFile = fileURLToPath(
  new URL("../docker-compose.test.yaml", import.meta.url),
);
const dataDirectory = "/var/lib/postgresql/data";

interface AdminCredentialIdentity {
  secretName: string;
  containerPath: string;
}

interface ComposeService {
  image?: string;
  environment?: Record<string, string>;
  ports?: Array<{
    target: number;
    published?: string;
    host_ip?: string;
  }>;
  volumes?: Array<{ source: string; target: string; type: string }>;
  networks?: string[] | Record<string, unknown>;
  secrets?: Array<string | { source: string; target?: string }>;
}

interface ComposeConfig {
  name?: string;
  services?: Record<string, ComposeService>;
  volumes?: Record<string, { name?: string }>;
  networks?: Record<string, { name?: string }>;
  secrets?: Record<string, { file?: string }>;
}

interface DatabaseServerIdentity {
  database: string;
  user: string;
  address: string | null;
  port: number | null;
}

export interface AnalyticsDatabaseIdentity {
  database: string;
  address: string;
  port: number;
}

interface ContainerInspection {
  Config?: {
    Image?: string;
    Labels?: Record<string, string>;
  };
  State?: { Status?: string };
  Mounts?: Array<{
    Type: string;
    Name?: string;
    Source?: string;
    Destination: string;
  }>;
  HostConfig?: {
    PortBindings?: Record<
      string,
      Array<{ HostIp?: string; HostPort?: string }> | null
    >;
  };
  NetworkSettings?: {
    Networks?: Record<string, { IPAddress?: string }>;
  };
}

async function docker(args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("docker", args, {
    encoding: "utf8",
    timeout: 10_000,
    maxBuffer: 1024 * 1024,
  });
  return stdout.trim();
}

export function assertAnalyticsComposeConfiguration(
  composeFile: string,
  project: string,
  volumeName: string,
  networkName: string,
): void {
  const isTestDatabase = process.env["ANALYTICS_TEST_DATABASE"] === "1";
  const matchesExpectedIdentity = isTestDatabase
    ? resolve(composeFile) === resolve(testComposeFile) &&
      project === "graft-ai-analytics-test" &&
      volumeName === "graft-ai-analytics-test-pgdata" &&
      networkName === "graft-ai-analytics-test-internal"
    : resolve(composeFile) === resolve(defaultComposeFile) &&
      project === "graft-ai-analytics" &&
      volumeName === ANALYTICS_VOLUME_NAME &&
      networkName === "graft-ai-analytics-internal";
  if (!matchesExpectedIdentity) {
    throw new Error("unexpected Analytics Compose configuration");
  }
}

export function resolveAnalyticsComposeFile(
  testDatabase: boolean,
  configuredComposeFile?: string,
): string {
  return resolve(
    configuredComposeFile ??
      (testDatabase ? testComposeFile : defaultComposeFile),
  );
}

export function analyticsAdminCredentialIdentity(
  testDatabase: boolean,
): AdminCredentialIdentity {
  return testDatabase
    ? {
        secretName: "analytics_test_admin_password",
        containerPath: "/run/secrets/analytics_test_admin_password",
      }
    : {
        secretName: "analytics_admin_password",
        containerPath: "/run/secrets/analytics_admin_password",
      };
}

async function readContainerIdentity(
  composeFile: string,
  service: string,
): Promise<ContainerInspection> {
  const containerId = await docker([
    "compose",
    "--file",
    composeFile,
    "ps",
    "--quiet",
    service,
  ]);
  if (!containerId || containerId.includes("\n")) {
    throw new Error(
      "expected exactly one running Analytics PostgreSQL service",
    );
  }
  return JSON.parse(
    await docker(["inspect", containerId]),
  )[0] as ContainerInspection;
}

export async function verifyAnalyticsDatabaseIdentity(
  client: PoolClient,
): Promise<AnalyticsDatabaseIdentity> {
  try {
    const context = await docker(["context", "show"]);
    if (!context) throw new Error("Docker context is unavailable");
    const testDatabase = process.env["ANALYTICS_TEST_DATABASE"] === "1";
    const composeFile = resolveAnalyticsComposeFile(
      testDatabase,
      process.env["ANALYTICS_COMPOSE_FILE"],
    );
    const adminCredential = analyticsAdminCredentialIdentity(testDatabase);
    const config = JSON.parse(
      await docker([
        "compose",
        "--file",
        composeFile,
        "config",
        "--format",
        "json",
      ]),
    ) as ComposeConfig;
    const project = config.name;
    const service = config.services?.["postgres"];
    const dbName = service?.environment?.["POSTGRES_DB"];
    const dbUser = service?.environment?.["POSTGRES_USER"];
    const volume = service?.volumes?.find(
      ({ target }) => target === dataDirectory,
    );
    const volumeName = volume
      ? config.volumes?.[volume.source]?.name
      : undefined;
    const credential = config.secrets?.[adminCredential.secretName]?.file;
    if (
      !project ||
      !service?.image ||
      !dbName ||
      !dbUser ||
      volume?.type !== "volume" ||
      !volumeName ||
      !credential
    ) {
      throw new Error("Analytics Compose identity is incomplete");
    }
    const configuredNetworks = Array.isArray(service.networks)
      ? service.networks
      : Object.keys(service.networks ?? {});
    const expectedNetwork =
      configuredNetworks.length === 1
        ? (config.networks?.[configuredNetworks[0]!]?.name ??
          `${project}_${configuredNetworks[0]}`)
        : "";
    assertAnalyticsComposeConfiguration(
      composeFile,
      project,
      volumeName,
      expectedNetwork,
    );

    const [result, container] = await Promise.all([
      client.query<DatabaseServerIdentity>(
        "SELECT current_database() AS database, current_user AS user, host(inet_server_addr()) AS address, inet_server_port() AS port",
      ),
      readContainerIdentity(composeFile, "postgres"),
    ]);
    const server = result.rows[0];
    if (!server) throw new Error("database identity query returned no row");
    const expectedConfig = resolve(composeFile);
    const labels = container.Config?.Labels ?? {};
    const actualNetworks = container.NetworkSettings?.Networks ?? {};
    const networkName = configuredNetworks
      .map((name) => config.networks?.[name]?.name ?? `${project}_${name}`)
      .find((name) => actualNetworks[name]?.IPAddress === server.address);
    const dataMount = container.Mounts?.find(
      ({ Destination }) => Destination === dataDirectory,
    );
    const secretMount = container.Mounts?.find(
      ({ Destination }) => Destination === adminCredential.containerPath,
    );
    const bindings = container.HostConfig?.PortBindings?.["5432/tcp"] ?? [];
    const binding = bindings[0];
    if (
      labels["com.docker.compose.project"] !== project ||
      labels["com.docker.compose.service"] !== "postgres" ||
      labels["com.docker.compose.project.config_files"] !== expectedConfig ||
      container.State?.Status !== "running" ||
      container.Config?.Image !== service.image ||
      service.ports?.length !== 1 ||
      service.ports[0]?.target !== 5432 ||
      service.ports[0]?.host_ip !== "127.0.0.1" ||
      service.ports[0]?.published !==
        (process.env["ANALYTICS_DB_PORT"] ?? "55432") ||
      bindings.length !== 1 ||
      binding?.HostIp !== "127.0.0.1" ||
      binding.HostPort !== (process.env["ANALYTICS_DB_PORT"] ?? "55432") ||
      networkName !== expectedNetwork ||
      !dataMount ||
      dataMount.Type !== "volume" ||
      dataMount.Name !== volumeName ||
      dataMount.Destination !== dataDirectory ||
      !secretMount ||
      secretMount.Type !== "bind" ||
      resolve(secretMount.Source ?? "") !== resolve(credential) ||
      resolve(credential) !== resolve(getSecretDirectory(), "admin_password") ||
      !binding ||
      server.database !== dbName ||
      server.user !== dbUser ||
      server.address === null ||
      server.port !== 5432 ||
      (process.env["ANALYTICS_DB_HOST"] ?? "127.0.0.1") !== "127.0.0.1"
    ) {
      throw new Error("Analytics database identity does not match Compose");
    }
    return {
      database: server.database,
      address: server.address,
      port: server.port,
    };
  } catch {
    throw new Error(
      "Analytics database identity verification failed; refusing bootstrap",
    );
  }
}
