import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Pool } from "pg";
import { bootstrapRoles } from "./bootstrap.js";
import { collectCodexUsage } from "./codex-collector.js";
import { collectCodeRabbitUsage } from "./coderabbit-usage.js";
import { createAdminPool, createPool, type DatabaseRole } from "./database.js";
import { collectGitHubFromCli } from "./github-collector.js";
import { applyMigrations } from "./migrations.js";

export type AnalyticsCommand = "roles" | "migrate" | "collect" | "analyze";

export function parseCommand(args: readonly string[]): AnalyticsCommand {
  const command = args[0];
  if (
    command === "roles" ||
    command === "migrate" ||
    command === "collect" ||
    command === "analyze"
  ) {
    return command;
  }
  throw new Error("unsupported analytics command");
}

async function migrate(pool: Pool): Promise<void> {
  const directory = resolve(
    dirname(fileURLToPath(import.meta.url)),
    "../migrations",
  );
  const applied = await applyMigrations(pool, directory);
  console.log(`Analytics migrations complete (${applied.length} applied).`);
}

async function analyze(pool: Pool): Promise<void> {
  const [
    repositories,
    reviews,
    candidates,
    findingStatus,
    usage,
    usageCollectionStatus,
  ] = await Promise.all([
    pool.query(
      `SELECT r.owner, r.name, count(p.id)::integer AS pull_request_count
       FROM analytics.repositories r LEFT JOIN analytics.pull_requests p ON p.repository_id = r.id
       GROUP BY r.id ORDER BY r.owner, r.name`,
    ),
    pool.query(
      `SELECT r.owner, r.name, p.review_status, count(*)::integer AS pull_request_count
       FROM analytics.pull_requests p JOIN analytics.repositories r ON r.id = p.repository_id
       GROUP BY r.owner, r.name, p.review_status ORDER BY r.owner, r.name, p.review_status`,
    ),
    pool.query(
      `SELECT r.owner, r.name, c.severity, c.category, c.effort, count(*)::integer AS candidate_count
       FROM analytics.finding_candidates c JOIN analytics.repositories r ON r.id = c.repository_id
       GROUP BY r.owner, r.name, c.severity, c.category, c.effort
       ORDER BY r.owner, r.name, c.severity NULLS LAST, c.category NULLS LAST, c.effort NULLS LAST`,
    ),
    pool.query(
      `SELECT r.owner, r.name, p.number AS pull_request_number,
       c.external_id, c.severity, c.category, c.effort,
       s.resolved, s.outdated, s.observed_at, s.last_observed_at
       FROM analytics.finding_candidates c
       JOIN analytics.repositories r ON r.id = c.repository_id
       JOIN analytics.pull_requests p ON p.id = c.pull_request_id
       JOIN analytics.latest_finding_status s ON s.finding_candidate_id = c.id
       ORDER BY r.owner, r.name, p.number, c.external_id`,
    ),
    pool.query(
      `SELECT provider, source_id, observation_key, scope, window_id, unit, period_started_at,
       period_ends_at, reset_at, usage, limit_value, usage_ratio, remaining, status,
       observed_at, last_observed_at, external_updated_at
       FROM analytics.latest_provider_usage
       ORDER BY provider, source_id, scope, observation_key, window_id NULLS FIRST`,
    ),
    pool.query(
      `SELECT provider, source_id, run_id, observed_at, status, coverage, error_code
       FROM analytics.latest_provider_collection_status
       ORDER BY provider, source_id`,
    ),
  ]);
  console.log(
    JSON.stringify(
      {
        repositories: repositories.rows,
        review_status: reviews.rows,
        finding_candidates: candidates.rows,
        finding_status: findingStatus.rows,
        provider_usage: usage.rows,
        provider_collection_status: usageCollectionStatus.rows,
      },
      null,
      2,
    ),
  );
}

async function collect(pool: Pool): Promise<void> {
  const results = await Promise.allSettled([
    collectGitHubFromCli(pool),
    collectCodexUsage(pool),
    collectCodeRabbitUsage(pool),
  ]);
  const output = results.map((result, index) => {
    if (result.status === "fulfilled") return result.value;
    const provider = ["github", "codex", "coderabbit"][index] ?? "unknown";
    return { provider, status: "failed", errorCode: "collector_failed" };
  });
  console.log(JSON.stringify(output, null, 2));
  if (
    output.some(
      (result) =>
        result.status === "failed" || result.status === "schema_error",
    )
  ) {
    process.exitCode = 1;
  }
}

export async function run(command: AnalyticsCommand): Promise<void> {
  if (command === "roles") {
    const pool = await createAdminPool();
    try {
      await bootstrapRoles(pool);
      console.log("Analytics database roles are ready.");
    } finally {
      await pool.end();
    }
    return;
  }
  const role: DatabaseRole =
    command === "migrate"
      ? "migrator"
      : command === "collect"
        ? "collector"
        : "reader";
  const pool = await createPool(role);
  try {
    if (command === "migrate") await migrate(pool);
    else if (command === "analyze") await analyze(pool);
    else await collect(pool);
  } finally {
    await pool.end();
  }
}

const isDirectExecution =
  process.argv[1] !== undefined &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isDirectExecution) {
  try {
    await run(parseCommand(process.argv.slice(2)));
  } catch (error) {
    const code =
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      typeof error.code === "string"
        ? error.code
        : "unknown";
    console.error(
      `Analytics command failed (${code}); inspect local configuration and collection status.`,
    );
    process.exitCode = 1;
  }
}
