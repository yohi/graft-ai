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
  recordProviderCollectionStatus,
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
      assert.equal(Number(result.rows[0]?.count), 5);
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
  "latest provider usage follows last observation and preserves scope and window identity",
  { skip: !runIntegration },
  async () => {
    const collector = await createPool("collector");
    try {
      await withTransaction(collector, async (client) => {
        const snapshot = {
          provider: "latest-fixture",
          sourceId: "scope-window-test",
          observationKey: "quota:window-a",
          observedAt: new Date("2026-12-13T01:00:00Z"),
          scope: "subscription",
          windowId: "window-a",
          unit: "requests",
          usage: 4,
          limit: 10,
          usageRatio: 0.4,
          status: "success" as const,
          snapshotHash: "snapshot-a",
        };
        await upsertProviderUsageObservation(client, snapshot);
        await upsertProviderUsageObservation(client, {
          ...snapshot,
          observedAt: new Date("2026-12-13T01:10:00Z"),
          status: "unsupported",
          usage: null,
          limit: null,
          usageRatio: null,
          snapshotHash: "snapshot-b",
        });
        const unsupported = await client.query<{
          status: string;
          usage: string | null;
        }>(
          `SELECT status, usage FROM analytics.latest_provider_usage
           WHERE provider = 'latest-fixture' AND source_id = 'scope-window-test'
             AND observation_key = 'quota:window-a' AND scope = 'subscription'
             AND window_id = 'window-a'`,
        );
        assert.deepEqual(unsupported.rows[0], {
          status: "unsupported",
          usage: null,
        });
        await upsertProviderUsageObservation(client, {
          ...snapshot,
          observedAt: new Date("2026-12-13T01:20:00Z"),
        });
        for (const [snapshotHash, usage] of [
          ["tie-first", 1],
          ["tie-second", 2],
        ] as const) {
          await upsertProviderUsageObservation(client, {
            ...snapshot,
            observationKey: "quota:tied",
            windowId: "window-tied",
            observedAt: new Date("2026-12-13T01:25:00Z"),
            usage,
            snapshotHash,
          });
        }
        const tiedLatest = await client.query<{
          usage: string | null;
        }>(
          `SELECT usage FROM analytics.latest_provider_usage
           WHERE provider = 'latest-fixture' AND source_id = 'scope-window-test'
             AND observation_key = 'quota:tied' AND window_id = 'window-tied'`,
        );
        assert.equal(tiedLatest.rows[0]?.usage, "2");
        const latest = await client.query<{
          scope: string;
          window_id: string | null;
          status: string;
          usage: string | null;
          last_observed_at: Date;
        }>(
          `SELECT scope, window_id, status, usage, last_observed_at
           FROM analytics.latest_provider_usage
           WHERE provider = 'latest-fixture' AND source_id = 'scope-window-test'
             AND observation_key = 'quota:window-a'
           ORDER BY scope`,
        );
        assert.deepEqual(latest.rows, [
          {
            scope: "subscription",
            window_id: "window-a",
            status: "success",
            usage: "4",
            last_observed_at: new Date("2026-12-13T01:20:00Z"),
          },
        ]);
        await upsertProviderUsageObservation(client, {
          ...snapshot,
          scope: "other_scope",
          windowId: null,
          observedAt: new Date("2026-12-13T01:15:00Z"),
          snapshotHash: "snapshot-a-other-scope",
        });
        const scopeRows = await client.query<{ scope: string }>(
          `SELECT scope FROM analytics.latest_provider_usage
           WHERE provider = 'latest-fixture' AND source_id = 'scope-window-test'
             AND observation_key = 'quota:window-a'
           ORDER BY scope`,
        );
        assert.deepEqual(scopeRows.rows, [
          { scope: "other_scope" },
          { scope: "subscription" },
        ]);
        throw new Error("rollback latest provider fixture");
      }).catch((error: unknown) => {
        if (
          !(error instanceof Error) ||
          error.message !== "rollback latest provider fixture"
        )
          throw error;
      });
    } finally {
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
      externalId: "800",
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
        const unknownThreadStatus = await client.query<{
          resolved: boolean | null;
          outdated: boolean | null;
        }>(
          `SELECT resolved, outdated FROM analytics.latest_finding_status
           WHERE finding_candidate_id = $1`,
          [candidateId],
        );
        assert.deepEqual(unknownThreadStatus.rows[0], {
          resolved: null,
          outdated: null,
        });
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
          observationHash: "thread-open",
          observedAt: new Date("2026-12-13T00:02:00Z"),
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
        const statusAfterResolve = await client.query<{
          resolved: boolean | null;
          outdated: boolean | null;
        }>(
          `SELECT resolved, outdated FROM analytics.latest_finding_status
           WHERE finding_candidate_id = $1`,
          [candidateId],
        );
        assert.deepEqual(statusAfterResolve.rows[0], {
          resolved: true,
          outdated: false,
        });
        await observeReviewThread(client, {
          threadId,
          observationHash: "thread-reopened",
          observedAt: new Date("2026-12-13T00:04:00Z"),
          resolved: false,
          outdated: false,
        });
        const statusAfterReopen = await client.query<{
          resolved: boolean | null;
          outdated: boolean | null;
        }>(
          `SELECT resolved, outdated FROM analytics.latest_finding_status
           WHERE finding_candidate_id = $1`,
          [candidateId],
        );
        assert.deepEqual(statusAfterReopen.rows[0], {
          resolved: false,
          outdated: false,
        });
        await observeReviewThread(client, {
          threadId,
          observationHash: "thread-outdated",
          observedAt: new Date("2026-12-13T00:05:00Z"),
          resolved: false,
          outdated: true,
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
          thread_observations: string;
        }>(
          `SELECT
           (SELECT count(*) FROM analytics.repositories WHERE owner = 'analytics-fixture' AND name = 'idempotency')::text AS repositories,
           (SELECT count(*) FROM analytics.pull_requests WHERE repository_id = $1)::text AS pull_requests,
           (SELECT count(*) FROM analytics.finding_candidates WHERE pull_request_id = $2)::text AS candidates,
           (SELECT count(*) FROM analytics.finding_observations WHERE finding_candidate_id = $3)::text AS observations,
           (SELECT count(*) FROM analytics.review_thread_observations WHERE thread_id = $4)::text AS thread_observations`,
          [repositoryId, pullRequestId, candidateId, threadId],
        );
        assert.deepEqual(counts.rows[0], {
          repositories: "1",
          pull_requests: "1",
          candidates: "1",
          observations: "2",
          thread_observations: "4",
        });
        const findingStatus = await client.query<{
          resolved: boolean | null;
          outdated: boolean | null;
        }>(
          `SELECT resolved, outdated FROM analytics.latest_finding_status
           WHERE finding_candidate_id = $1`,
          [candidateId],
        );
        assert.deepEqual(findingStatus.rows[0], {
          resolved: false,
          outdated: true,
        });
        const secondThreadId = await upsertReviewThread(
          client,
          repositoryId,
          pullRequestId,
          "PRRT_synthetic_2",
          "src/example.ts",
          3,
          new Date("2026-12-13T00:05:00Z"),
        );
        await linkThreadComment(client, secondThreadId, commentId);
        await observeReviewThread(client, {
          threadId: secondThreadId,
          observationHash: "second-thread-outdated",
          observedAt: new Date("2026-12-13T00:05:00Z"),
          resolved: false,
          outdated: true,
        });
        const candidateStatusRows = await client.query<{ count: string }>(
          `SELECT count(*)::text AS count
           FROM analytics.latest_finding_status
           WHERE finding_candidate_id = $1`,
          [candidateId],
        );
        assert.equal(candidateStatusRows.rows[0]?.count, "1");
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
        await upsertProviderUsageObservation(client, {
          ...snapshot,
          observedAt: new Date("2026-12-13T01:30:00Z"),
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
            WHERE provider = 'synthetic' AND source_id = 'fixture'
              AND observation_key = 'quota:window-a' AND scope = 'subscription'`,
        );
        assert.equal(result.rows[0]?.count, "2");
        assert.deepEqual(result.rows[0]?.statuses, ["success", "unsupported"]);
        assert.equal(
          new Date(result.rows[0]?.last_seen ?? 0).toISOString(),
          "2026-12-13T01:30:00.000Z",
        );
        const latestQuota = await client.query<{
          usage: string | null;
          status: string;
          last_observed_at: Date;
        }>(
          `SELECT usage, status, last_observed_at
           FROM analytics.latest_provider_usage
           WHERE provider = 'synthetic' AND source_id = 'fixture'
             AND observation_key = 'quota:window-a' AND scope = 'subscription'
             AND window_id = 'window-a'`,
        );
        assert.deepEqual(latestQuota.rows[0], {
          usage: "4",
          status: "success",
          last_observed_at: new Date("2026-12-13T01:30:00Z"),
        });
        await upsertProviderUsageObservation(client, {
          ...snapshot,
          scope: "other_scope",
          windowId: null,
          observedAt: new Date("2026-12-13T01:31:00Z"),
          snapshotHash: "quota-state-a-other-scope",
        });
        await upsertProviderUsageObservation(client, {
          ...snapshot,
          observationKey: "quota:window-b",
          windowId: "window-b",
          observedAt: new Date("2026-12-13T01:32:00Z"),
          snapshotHash: "quota-window-b",
        });
        const distinctScopesAndWindows = await client.query<{
          observation_key: string;
          scope: string;
          window_id: string | null;
        }>(
          `SELECT observation_key, scope, window_id
           FROM analytics.latest_provider_usage
           WHERE provider = 'synthetic' AND source_id = 'fixture'
           ORDER BY observation_key, scope`,
        );
        assert.deepEqual(distinctScopesAndWindows.rows, [
          {
            observation_key: "quota:window-a",
            scope: "other_scope",
            window_id: null,
          },
          {
            observation_key: "quota:window-a",
            scope: "subscription",
            window_id: "window-a",
          },
          {
            observation_key: "quota:window-b",
            scope: "subscription",
            window_id: "window-b",
          },
        ]);
        await recordProviderCollectionStatus(client, {
          provider: "synthetic",
          sourceId: "fixture",
          observedAt: new Date("2026-12-13T01:40:00Z"),
          status: "success",
          coverage: { usage: "success" },
        });
        await recordProviderCollectionStatus(client, {
          provider: "synthetic",
          sourceId: "fixture",
          observedAt: new Date("2026-12-13T01:50:00Z"),
          status: "blocked",
          coverage: { usage: "blocked" },
          errorCode: "forbidden",
        });
        const collectionStatus = await client.query<{
          status: string;
          error_code: string | null;
        }>(
          `SELECT status, error_code
           FROM analytics.latest_provider_collection_status
           WHERE provider = 'synthetic' AND source_id = 'fixture'`,
        );
        assert.deepEqual(collectionStatus.rows[0], {
          status: "blocked",
          error_code: "forbidden",
        });
        const lastSuccessfulQuota = await client.query<{
          status: string;
          usage: string | null;
        }>(
          `SELECT status, usage FROM analytics.latest_provider_usage
           WHERE provider = 'synthetic' AND source_id = 'fixture'
             AND observation_key = 'quota:window-a' AND scope = 'subscription'
             AND window_id = 'window-a'`,
        );
        assert.deepEqual(lastSuccessfulQuota.rows[0], {
          status: "success",
          usage: "4",
        });
        await recordProviderCollectionStatus(client, {
          provider: "synthetic",
          sourceId: "fixture",
          observedAt: new Date("2026-12-13T01:55:00Z"),
          status: "failed",
          coverage: { usage: "failed" },
          errorCode: "network",
        });
        const failedStatus = await client.query<{ status: string }>(
          `SELECT status FROM analytics.latest_provider_collection_status
           WHERE provider = 'synthetic' AND source_id = 'fixture'`,
        );
        assert.equal(failedStatus.rows[0]?.status, "failed");
        await recordProviderCollectionStatus(client, {
          provider: "synthetic",
          sourceId: "fixture",
          observedAt: new Date("2026-12-13T02:00:00Z"),
          status: "success",
          coverage: { usage: "success" },
        });
        const recoveredStatus = await client.query<{ status: string }>(
          `SELECT status FROM analytics.latest_provider_collection_status
           WHERE provider = 'synthetic' AND source_id = 'fixture'`,
        );
        assert.equal(recoveredStatus.rows[0]?.status, "success");
        await recordProviderCollectionStatus(client, {
          provider: "coderabbit",
          sourceId: "coderabbit-usage",
          observedAt: new Date("2026-12-13T02:10:00Z"),
          status: "partial",
          coverage: { usage: "success", credits: "failed" },
        });
        await recordProviderCollectionStatus(client, {
          provider: "coderabbit",
          sourceId: "coderabbit-credits",
          observedAt: new Date("2026-12-13T02:10:00Z"),
          status: "failed",
          coverage: { prepaid: "failed", legacyCli: "failed" },
          errorCode: "network",
        });
        const codeRabbitStatuses = await client.query<{
          source_id: string;
          status: string;
        }>(
          `SELECT source_id, status FROM analytics.latest_provider_collection_status
           WHERE provider = 'coderabbit' ORDER BY source_id`,
        );
        assert.deepEqual(codeRabbitStatuses.rows, [
          { source_id: "coderabbit-credits", status: "failed" },
          { source_id: "coderabbit-usage", status: "partial" },
        ]);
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
