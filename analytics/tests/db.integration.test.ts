import assert from "node:assert/strict";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { bootstrapRoles } from "../src/bootstrap.js";
import { createAdminPool, createPool } from "../src/database.js";
import { applyMigrations } from "../src/migrations.js";
import {
  observeFinding,
  observeReviewThread,
  createCollectionRun,
  finishCollectionRun,
  getRunningCollectionRun,
  linkThreadComment,
  upsertReviewComment,
  upsertReviewThread,
  upsertProviderUsageObservation,
  upsertFindingCandidate,
  upsertPullRequest,
  upsertRepository,
  withTransaction,
  reopenCollectionRun,
} from "../src/store.js";
import type {
  FindingCandidateInput,
  PullRequestInput,
  RepositoryInput,
} from "../src/store.js";
import { parseReviewComment } from "../src/review-parser.js";

const directory = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../migrations",
);
const runIntegration = process.env["ANALYTICS_TEST_DATABASE"] === "1";

test(
  "migrations are repeatable and analytics reader is read-only",
  { skip: !runIntegration },
  async () => {
    const admin = await createAdminPool();
    const migrator = await createPool("migrator");
    const reader = await createPool("reader");
    try {
      await bootstrapRoles(admin);
      await applyMigrations(migrator, directory);
      await applyMigrations(migrator, directory);
      const result = await reader.query<{ count: string }>(
        "SELECT count(*)::text AS count FROM analytics.schema_migrations",
      );
      assert.equal(Number(result.rows[0]?.count), 4);
      const roles = await reader.query<{ role: string; can_login: boolean }>(
        "SELECT rolname AS role, rolcanlogin AS can_login FROM pg_roles WHERE rolname IN ('analytics_migrator', 'analytics_collector', 'analytics_reader') ORDER BY rolname",
      );
      assert.deepEqual(
        roles.rows.map(({ role, can_login }) => [role, can_login]),
        [
          ["analytics_collector", true],
          ["analytics_migrator", true],
          ["analytics_reader", true],
        ],
      );
      const grant = await reader.query<{
        can_insert: boolean;
        can_select: boolean;
      }>(
        "SELECT has_table_privilege('analytics_reader', 'analytics.repositories', 'INSERT') AS can_insert, has_table_privilege('analytics_reader', 'analytics.repositories', 'SELECT') AS can_select",
      );
      assert.deepEqual(grant.rows[0], { can_insert: false, can_select: true });
      await assert.rejects(
        reader.query(
          "INSERT INTO analytics.repositories (host, owner, name, updated_at) VALUES ('github.com', 'fixture', 'readonly-test', now())",
        ),
        { code: "42501" },
      );
    } finally {
      await Promise.all([admin.end(), migrator.end(), reader.end()]);
    }
  },
);

test(
  "resumes an incomplete partial collection run without discarding its checkpoint",
  { skip: !runIntegration },
  async () => {
    const collector = await createPool("collector");
    const runId = "b7687e0e-2742-4c5a-8ee6-8ea7ca3cc884";
    try {
      await withTransaction(collector, async (client) => {
        await createCollectionRun(client, "resume-fixture", new Date(), runId);
        await finishCollectionRun(client, runId, {
          status: "partial",
          finishedAt: new Date(),
          coverage: { page: "partial" },
          checkpoint: { nextUrl: "https://api.github.com/items?page=2" },
        });
      });
      const resumable = await getRunningCollectionRun(
        collector,
        "resume-fixture",
      );
      assert.equal(resumable?.id, runId);
      assert.equal(
        resumable?.checkpoint["nextUrl"],
        "https://api.github.com/items?page=2",
      );
      await reopenCollectionRun(collector, runId);
      const state = await collector.query<{
        status: string;
        finished_at: Date | null;
      }>(
        "SELECT status, finished_at FROM analytics.collection_runs WHERE id = $1",
        [runId],
      );
      assert.deepEqual(state.rows[0], { status: "running", finished_at: null });
    } finally {
      await collector.query(
        "DELETE FROM analytics.collection_runs WHERE id = $1",
        [runId],
      );
      await collector.end();
    }
  },
);

test(
  "upserts external identities once and preserves finding state changes",
  { skip: !runIntegration },
  async () => {
    const collector = await createPool("collector");
    const repository: RepositoryInput = {
      host: "github.com",
      owner: "analytics-fixture",
      name: "idempotency",
      updatedAt: new Date("2026-12-13T00:00:00Z"),
    };
    const pullRequest: PullRequestInput = {
      number: 1,
      title: "synthetic",
      state: "open",
      reviewStatus: "findings",
      updatedAt: new Date("2026-12-13T00:00:00Z"),
      observedAt: new Date("2026-12-13T00:01:00Z"),
    };
    const finding: FindingCandidateInput = {
      externalId: "synthetic-comment-1",
      sourceKind: "inline",
      classificationSource: "coderabbit",
      severity: "high",
      bodyExcerpt: "synthetic finding",
      updatedAt: new Date("2026-12-13T00:00:00Z"),
    };
    try {
      await withTransaction(collector, async (client) => {
        const repositoryId = await upsertRepository(client, repository);
        const pullRequestId = await upsertPullRequest(
          client,
          repositoryId,
          pullRequest,
        );
        const candidateId = await upsertFindingCandidate(
          client,
          repositoryId,
          pullRequestId,
          finding,
        );
        await upsertFindingCandidate(
          client,
          repositoryId,
          pullRequestId,
          finding,
        );
        const commentId = await upsertReviewComment(
          client,
          repositoryId,
          pullRequestId,
          parseReviewComment(
            {
              id: 800,
              user: { login: "coderabbitai[bot]" },
              body: "## [Bug]\n**Severity:** High",
              created_at: "2026-12-13T00:00:00Z",
              updated_at: "2026-12-13T00:00:00Z",
            },
            "inline",
          ),
        );
        const threadId = await upsertReviewThread(
          client,
          repositoryId,
          pullRequestId,
          "PRRT_synthetic",
          "src/example.ts",
          3,
          new Date("2026-12-13T00:00:00Z"),
        );
        await linkThreadComment(client, threadId, commentId);
        await observeReviewThread(client, {
          threadId,
          observationHash: "thread-open",
          observedAt: new Date("2026-12-13T00:01:00Z"),
          resolved: false,
          outdated: false,
        });
        await observeReviewThread(client, {
          threadId,
          observationHash: "thread-resolved",
          observedAt: new Date("2026-12-13T00:03:00Z"),
          resolved: true,
          outdated: false,
        });
        await observeFinding(client, candidateId, {
          observationHash: "open-state",
          observedAt: new Date("2026-12-13T00:01:00Z"),
          resolved: false,
          outdated: false,
        });
        await observeFinding(client, candidateId, {
          observationHash: "open-state",
          observedAt: new Date("2026-12-13T00:02:00Z"),
          resolved: false,
          outdated: false,
        });
        await observeFinding(client, candidateId, {
          observationHash: "resolved-state",
          observedAt: new Date("2026-12-13T00:03:00Z"),
          resolved: true,
          outdated: false,
        });
        const counts = await client.query<{
          repositories: string;
          pull_requests: string;
          candidates: string;
          observations: string;
        }>(
          `SELECT
           (SELECT count(*) FROM analytics.repositories WHERE owner = 'analytics-fixture' AND name = 'idempotency')::text AS repositories,
           (SELECT count(*) FROM analytics.pull_requests WHERE repository_id = $1)::text AS pull_requests,
           (SELECT count(*) FROM analytics.finding_candidates WHERE pull_request_id = $2)::text AS candidates,
           (SELECT count(*) FROM analytics.finding_observations WHERE finding_candidate_id = $3)::text AS observations`,
          [repositoryId, pullRequestId, candidateId],
        );
        assert.deepEqual(counts.rows[0], {
          repositories: "1",
          pull_requests: "1",
          candidates: "1",
          observations: "2",
        });
        throw new Error("rollback fixture transaction");
      }).catch((error: unknown) => {
        if (
          !(error instanceof Error) ||
          error.message !== "rollback fixture transaction"
        )
          throw error;
      });
      await withTransaction(collector, async (client) => {
        const runId = await createCollectionRun(
          client,
          "synthetic-collector",
          new Date("2026-12-13T01:00:00Z"),
        );
        await finishCollectionRun(client, runId, {
          status: "partial",
          finishedAt: new Date("2026-12-13T01:01:00Z"),
          coverage: { expected: 2, collected: 1 },
          errorCode: "fixture_partial",
        });
        const snapshot = {
          provider: "synthetic",
          sourceId: "fixture",
          observationKey: "quota:window-a",
          observedAt: new Date("2026-12-13T01:00:00Z"),
          scope: "subscription",
          windowId: "window-a",
          unit: "requests",
          usage: 4,
          limit: 10,
          usageRatio: 0.4,
          status: "success" as const,
          snapshotHash: "quota-state-a",
        };
        await upsertProviderUsageObservation(client, snapshot);
        await upsertProviderUsageObservation(client, {
          ...snapshot,
          observedAt: new Date("2026-12-13T01:10:00Z"),
        });
        await upsertProviderUsageObservation(client, {
          ...snapshot,
          observedAt: new Date("2026-12-13T01:20:00Z"),
          usage: undefined,
          limit: undefined,
          usageRatio: undefined,
          status: "unsupported",
          snapshotHash: "quota-state-b",
        });
        const result = await client.query<{
          count: string;
          last_seen: Date;
          statuses: string[];
        }>(
          `SELECT count(*)::text AS count,
            max(last_observed_at) FILTER (WHERE snapshot_hash = 'quota-state-a') AS last_seen,
            array_agg(status ORDER BY observed_at) AS statuses
           FROM analytics.provider_usage_observations
           WHERE provider = 'synthetic' AND source_id = 'fixture' AND observation_key = 'quota:window-a'`,
        );
        assert.equal(result.rows[0]?.count, "2");
        assert.deepEqual(result.rows[0]?.statuses, ["success", "unsupported"]);
        assert.equal(
          new Date(result.rows[0]?.last_seen ?? 0).toISOString(),
          "2026-12-13T01:10:00.000Z",
        );
        throw new Error("rollback usage transaction");
      }).catch((error: unknown) => {
        if (
          !(error instanceof Error) ||
          error.message !== "rollback usage transaction"
        )
          throw error;
      });
      await withTransaction(collector, async (client) => {
        const repoId = await upsertRepository(client, {
          host: "github.com",
          owner: "analytics-fixture",
          name: "task-rollup",
          updatedAt: new Date("2026-12-13T02:00:00Z"),
        });
        const prId = await upsertPullRequest(client, repoId, {
          number: 2,
          title: "synthetic rollup",
          state: "closed",
          reviewStatus: "findings",
          updatedAt: new Date("2026-12-13T02:00:00Z"),
          observedAt: new Date("2026-12-13T02:00:00Z"),
        });
        await client.query(
          "INSERT INTO analytics.tasks (id, title) VALUES ('synthetic-task-1', 'Synthetic task')",
        );
        await client.query(
          "INSERT INTO analytics.task_pull_requests (task_id, pull_request_id, relation_source) VALUES ('synthetic-task-1', $1, 'fixture')",
          [prId],
        );
        await client.query(
          `INSERT INTO analytics.llm_requests (id, task_id, observed_at, input_tokens, output_tokens, is_rework)
           VALUES ('request-a', 'synthetic-task-1', now(), 50, 0, true),
                  ('request-b', 'synthetic-task-1', now(), 75, 75, false)`,
        );
        const firstFindingId = await upsertFindingCandidate(
          client,
          repoId,
          prId,
          {
            externalId: "rollup-comment-1",
            sourceKind: "inline",
            classificationSource: "coderabbit",
            severity: "high",
            updatedAt: new Date("2026-12-13T02:00:00Z"),
          },
        );
        const secondFindingId = await upsertFindingCandidate(
          client,
          repoId,
          prId,
          {
            externalId: "rollup-comment-2",
            sourceKind: "inline",
            classificationSource: "coderabbit",
            severity: "low",
            updatedAt: new Date("2026-12-13T02:00:00Z"),
          },
        );
        const summary = await client.query<{
          request_count: string;
          total_tokens: string;
          rework_tokens: string;
          finding_candidate_count: string;
          review_observed: boolean;
        }>(
          "SELECT * FROM analytics.task_analytics_summary WHERE task_id = 'synthetic-task-1'",
        );
        assert.deepEqual(summary.rows[0], {
          task_id: "synthetic-task-1",
          request_count: "2",
          total_tokens: "200",
          rework_tokens: "50",
          finding_candidate_count: "2",
          review_observed: true,
        });
        assert.ok(firstFindingId);
        assert.ok(secondFindingId);
        throw new Error("rollback rollup transaction");
      }).catch((error: unknown) => {
        if (
          !(error instanceof Error) ||
          error.message !== "rollback rollup transaction"
        )
          throw error;
      });
    } finally {
      await collector.end();
    }
  },
);
