import { randomUUID } from "node:crypto";
import type { Pool, PoolClient, QueryResult } from "pg";
import type { ParsedReviewComment } from "./review-parser.js";

export interface RepositoryInput {
  host: string;
  owner: string;
  name: string;
  externalNodeId?: string | null;
  createdAt?: Date | null;
  updatedAt: Date;
}

export interface PullRequestInput {
  number: number;
  externalNodeId?: string | null;
  title: string;
  author?: string | null;
  state: string;
  reviewStatus:
    | "not_reviewed"
    | "skip"
    | "observed"
    | "no_findings"
    | "findings"
    | "partial"
    | "unknown";
  createdAt?: Date | null;
  updatedAt: Date;
  closedAt?: Date | null;
  baseSha?: string | null;
  headSha?: string | null;
  observedAt: Date;
}

export interface FindingCandidateInput {
  externalId: string;
  externalNodeId?: string | null;
  sourceKind: "inline" | "issue_comment" | "review_summary" | "unknown";
  author?: string | null;
  replyToExternalId?: string | null;
  reviewExternalId?: string | null;
  threadExternalId?: string | null;
  bodyExcerpt?: string | null;
  severity?: "critical" | "high" | "medium" | "low" | "info" | "unknown" | null;
  category?: string | null;
  effort?:
    | "trivial"
    | "small"
    | "medium"
    | "large"
    | "low"
    | "high"
    | "unknown"
    | null;
  classificationSource: "coderabbit" | "heuristic" | "unknown";
  path?: string | null;
  line?: number | null;
  originalCommitSha?: string | null;
  createdAt?: Date | null;
  updatedAt: Date;
}

export interface FindingObservationInput {
  observationHash: string;
  observedAt: Date;
  externalUpdatedAt?: Date | null;
  resolved?: boolean | null;
  outdated?: boolean | null;
  payload?: Record<string, unknown>;
}

export interface ProviderUsageObservationInput {
  provider: string;
  sourceId: string;
  observationKey: string;
  observedAt: Date;
  externalUpdatedAt?: Date | null;
  scope: string;
  windowId?: string | null;
  unit?: string | null;
  periodStartedAt?: Date | null;
  periodEndsAt?: Date | null;
  resetAt?: Date | null;
  usage?: number | null;
  limit?: number | null;
  usageRatio?: number | null;
  remaining?: number | null;
  status:
    "success" | "empty" | "unsupported" | "schema_error" | "failed" | "blocked";
  snapshotHash: string;
  details?: Record<string, unknown>;
}

export interface CollectionRunCompletion {
  status: "succeeded" | "partial" | "failed" | "blocked";
  finishedAt: Date;
  coverage: Record<string, unknown>;
  checkpoint?: Record<string, unknown>;
  errorCode?: string | null;
  errorSummary?: string | null;
}

export async function createCollectionRun(
  client: PoolClient,
  collector: string,
  startedAt: Date,
  id: string = randomUUID(),
): Promise<string> {
  await client.query(
    `INSERT INTO analytics.collection_runs (id, collector, status, started_at)
     VALUES ($1, $2, 'running', $3)`,
    [id, collector, startedAt],
  );
  return id;
}

export async function finishCollectionRun(
  client: PoolClient,
  id: string,
  completion: CollectionRunCompletion,
): Promise<void> {
  await client.query(
    `UPDATE analytics.collection_runs SET status = $2, finished_at = $3,
       coverage = $4, checkpoint = $5, error_code = $6, error_summary = $7
     WHERE id = $1 AND status = 'running'`,
    [
      id,
      completion.status,
      completion.finishedAt,
      JSON.stringify(completion.coverage),
      JSON.stringify(completion.checkpoint ?? {}),
      completion.errorCode ?? null,
      completion.errorSummary
        ? sanitizeBodyExcerpt(completion.errorSummary)
        : null,
    ],
  );
}

export async function getRunningCollectionRun(
  pool: Pool,
  collector: string,
): Promise<{
  id: string;
  checkpoint: Record<string, unknown>;
  coverage: Record<string, unknown>;
} | null> {
  const result = await pool.query<{
    id: string;
    checkpoint: Record<string, unknown>;
    coverage: Record<string, unknown>;
  }>(
    `SELECT id::text, checkpoint, coverage FROM analytics.collection_runs
     WHERE collector = $1 AND status IN ('running', 'partial') AND started_at > now() - interval '24 hours'
     ORDER BY started_at DESC LIMIT 1`,
    [collector],
  );
  return result.rows[0] ?? null;
}

export async function reopenCollectionRun(
  pool: Pool,
  id: string,
): Promise<void> {
  await pool.query(
    `UPDATE analytics.collection_runs
     SET status = 'running', finished_at = NULL, error_code = NULL, error_summary = NULL
     WHERE id = $1 AND status = 'partial'`,
    [id],
  );
}

export async function updateCollectionRunProgress(
  pool: Pool,
  id: string,
  checkpoint: Record<string, unknown>,
  coverage: Record<string, unknown>,
): Promise<void> {
  await pool.query(
    "UPDATE analytics.collection_runs SET checkpoint = $2, coverage = $3 WHERE id = $1 AND status = 'running'",
    [id, JSON.stringify(checkpoint), JSON.stringify(coverage)],
  );
}

export async function upsertProviderUsageObservation(
  client: PoolClient,
  input: ProviderUsageObservationInput,
): Promise<void> {
  await client.query(
    `INSERT INTO analytics.provider_usage_observations
       (provider, source_id, observation_key, observed_at, last_observed_at, external_updated_at,
        scope, window_id, unit, period_started_at, period_ends_at, reset_at, usage, limit_value,
        usage_ratio, remaining, status, snapshot_hash, details)
     VALUES ($1, $2, $3, $4, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
     ON CONFLICT (provider, source_id, observation_key, snapshot_hash) DO UPDATE SET
       last_observed_at = GREATEST(analytics.provider_usage_observations.last_observed_at, EXCLUDED.last_observed_at)`,
    [
      input.provider,
      input.sourceId,
      input.observationKey,
      input.observedAt,
      input.externalUpdatedAt ?? null,
      input.scope,
      input.windowId ?? null,
      input.unit ?? null,
      input.periodStartedAt ?? null,
      input.periodEndsAt ?? null,
      input.resetAt ?? null,
      input.usage ?? null,
      input.limit ?? null,
      input.usageRatio ?? null,
      input.remaining ?? null,
      input.status,
      input.snapshotHash,
      JSON.stringify(input.details ?? {}),
    ],
  );
}

export async function recordProviderCollectionStatus(
  client: PoolClient,
  input: {
    provider: string;
    sourceId: string;
    runId?: string | null;
    observedAt: Date;
    status:
      | "success"
      | "partial"
      | "empty"
      | "unsupported"
      | "schema_error"
      | "failed"
      | "blocked";
    coverage: Record<string, unknown>;
    errorCode?: string | null;
    errorSummary?: string | null;
  },
): Promise<void> {
  await client.query(
    `INSERT INTO analytics.provider_collection_status
       (provider, source_id, run_id, observed_at, status, coverage, error_code, error_summary)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (provider, source_id, observed_at) DO UPDATE SET
       run_id = EXCLUDED.run_id,
       status = EXCLUDED.status,
       coverage = EXCLUDED.coverage,
       error_code = EXCLUDED.error_code,
       error_summary = EXCLUDED.error_summary`,
    [
      input.provider,
      input.sourceId,
      input.runId ?? null,
      input.observedAt,
      input.status,
      JSON.stringify(input.coverage),
      input.errorCode ?? null,
      input.errorSummary ? sanitizeBodyExcerpt(input.errorSummary) : null,
    ],
  );
}

export async function withTransaction<T>(
  pool: Pool,
  callback: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await callback(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

function returnedId(result: QueryResult<{ id: string }>): string {
  const id = result.rows[0]?.id;
  if (!id) throw new Error("Analytics upsert returned no identity");
  return id;
}

export async function upsertRepository(
  client: PoolClient,
  input: RepositoryInput,
): Promise<string> {
  const result = await client.query<{ id: string }>(
    `INSERT INTO analytics.repositories (host, owner, name, external_node_id, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (host, owner, name) DO UPDATE SET
       external_node_id = COALESCE(EXCLUDED.external_node_id, analytics.repositories.external_node_id),
       created_at = COALESCE(analytics.repositories.created_at, EXCLUDED.created_at),
       updated_at = GREATEST(analytics.repositories.updated_at, EXCLUDED.updated_at)
     RETURNING id::text`,
    [
      input.host,
      input.owner,
      input.name,
      input.externalNodeId ?? null,
      input.createdAt ?? null,
      input.updatedAt,
    ],
  );
  return returnedId(result);
}

export async function upsertPullRequest(
  client: PoolClient,
  repositoryId: string,
  input: PullRequestInput,
): Promise<string> {
  const result = await client.query<{ id: string }>(
    `INSERT INTO analytics.pull_requests
       (repository_id, number, external_node_id, title, author, state, review_status, created_at, updated_at,
        closed_at, base_sha, head_sha, observed_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
     ON CONFLICT (repository_id, number) DO UPDATE SET
       external_node_id = COALESCE(EXCLUDED.external_node_id, analytics.pull_requests.external_node_id),
       title = EXCLUDED.title,
       author = COALESCE(EXCLUDED.author, analytics.pull_requests.author),
       state = EXCLUDED.state,
       review_status = EXCLUDED.review_status,
       created_at = COALESCE(analytics.pull_requests.created_at, EXCLUDED.created_at),
       updated_at = GREATEST(analytics.pull_requests.updated_at, EXCLUDED.updated_at),
       closed_at = EXCLUDED.closed_at,
       base_sha = COALESCE(EXCLUDED.base_sha, analytics.pull_requests.base_sha),
       head_sha = COALESCE(EXCLUDED.head_sha, analytics.pull_requests.head_sha),
       observed_at = GREATEST(analytics.pull_requests.observed_at, EXCLUDED.observed_at)
     RETURNING id::text`,
    [
      repositoryId,
      input.number,
      input.externalNodeId ?? null,
      input.title,
      input.author ?? null,
      input.state,
      input.reviewStatus,
      input.createdAt ?? null,
      input.updatedAt,
      input.closedAt ?? null,
      input.baseSha ?? null,
      input.headSha ?? null,
      input.observedAt,
    ],
  );
  return returnedId(result);
}

function sanitizeBodyExcerpt(value: string | null | undefined): string | null {
  if (!value) return null;
  return value
    .replace(/\bBearer\s+\S+/gi, "Bearer [REDACTED]")
    .replace(
      /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
      "[REDACTED]",
    )
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[REDACTED_EMAIL]")
    .slice(0, 1_000);
}

export async function upsertFindingCandidate(
  client: PoolClient,
  repositoryId: string,
  pullRequestId: string,
  input: FindingCandidateInput,
): Promise<string> {
  const result = await client.query<{ id: string }>(
    `INSERT INTO analytics.finding_candidates
       (repository_id, pull_request_id, external_id, external_node_id, source_kind, author,
        reply_to_external_id, review_external_id, thread_external_id, body_excerpt,
        severity, category, effort, classification_source, path, line, original_commit_sha, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)
     ON CONFLICT (source_kind, external_id) DO UPDATE SET
       external_node_id = COALESCE(EXCLUDED.external_node_id, analytics.finding_candidates.external_node_id),
       author = COALESCE(EXCLUDED.author, analytics.finding_candidates.author),
       reply_to_external_id = COALESCE(EXCLUDED.reply_to_external_id, analytics.finding_candidates.reply_to_external_id),
       review_external_id = COALESCE(EXCLUDED.review_external_id, analytics.finding_candidates.review_external_id),
       thread_external_id = COALESCE(EXCLUDED.thread_external_id, analytics.finding_candidates.thread_external_id),
       body_excerpt = COALESCE(EXCLUDED.body_excerpt, analytics.finding_candidates.body_excerpt),
       severity = EXCLUDED.severity,
       category = EXCLUDED.category,
       effort = EXCLUDED.effort,
       classification_source = EXCLUDED.classification_source,
       path = COALESCE(EXCLUDED.path, analytics.finding_candidates.path),
       line = COALESCE(EXCLUDED.line, analytics.finding_candidates.line),
       original_commit_sha = COALESCE(EXCLUDED.original_commit_sha, analytics.finding_candidates.original_commit_sha),
       updated_at = GREATEST(analytics.finding_candidates.updated_at, EXCLUDED.updated_at)
     RETURNING id::text`,
    [
      repositoryId,
      pullRequestId,
      input.externalId,
      input.externalNodeId ?? null,
      input.sourceKind,
      input.author ?? null,
      input.replyToExternalId ?? null,
      input.reviewExternalId ?? null,
      input.threadExternalId ?? null,
      sanitizeBodyExcerpt(input.bodyExcerpt),
      input.severity ?? "unknown",
      input.category ?? null,
      input.effort ?? "unknown",
      input.classificationSource,
      input.path ?? null,
      input.line ?? null,
      input.originalCommitSha ?? null,
      input.createdAt ?? null,
      input.updatedAt,
    ],
  );
  return returnedId(result);
}

export async function upsertReviewSubmission(
  client: PoolClient,
  repositoryId: string,
  pullRequestId: string,
  input: {
    externalId: string;
    author?: string | null;
    state?: string | null;
    commitSha?: string | null;
    submittedAt?: Date | null;
    updatedAt: Date;
  },
): Promise<string> {
  const result = await client.query<{ id: string }>(
    `INSERT INTO analytics.review_submissions
       (repository_id, pull_request_id, external_id, author, state, commit_sha, submitted_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (external_id) DO UPDATE SET
       author = COALESCE(EXCLUDED.author, analytics.review_submissions.author),
       state = COALESCE(EXCLUDED.state, analytics.review_submissions.state),
       commit_sha = COALESCE(EXCLUDED.commit_sha, analytics.review_submissions.commit_sha),
       submitted_at = COALESCE(analytics.review_submissions.submitted_at, EXCLUDED.submitted_at),
       updated_at = GREATEST(analytics.review_submissions.updated_at, EXCLUDED.updated_at)
     RETURNING id::text`,
    [
      repositoryId,
      pullRequestId,
      input.externalId,
      input.author ?? null,
      input.state ?? null,
      input.commitSha ?? null,
      input.submittedAt ?? null,
      input.updatedAt,
    ],
  );
  return returnedId(result);
}

export async function upsertReviewComment(
  client: PoolClient,
  repositoryId: string,
  pullRequestId: string,
  comment: ParsedReviewComment,
): Promise<string> {
  const result = await client.query<{ id: string }>(
    `INSERT INTO analytics.review_comments
       (repository_id, pull_request_id, external_id, external_node_id, source_kind, comment_kind,
        classification_source, author, reply_to_external_id, review_external_id, body_excerpt,
        severity, category, effort, path, line, commit_sha, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)
     ON CONFLICT (source_kind, external_id) DO UPDATE SET
       external_node_id = COALESCE(EXCLUDED.external_node_id, analytics.review_comments.external_node_id),
       comment_kind = EXCLUDED.comment_kind,
       classification_source = EXCLUDED.classification_source,
       author = COALESCE(EXCLUDED.author, analytics.review_comments.author),
       reply_to_external_id = COALESCE(EXCLUDED.reply_to_external_id, analytics.review_comments.reply_to_external_id),
       review_external_id = COALESCE(EXCLUDED.review_external_id, analytics.review_comments.review_external_id),
       body_excerpt = COALESCE(EXCLUDED.body_excerpt, analytics.review_comments.body_excerpt),
       severity = EXCLUDED.severity,
       category = EXCLUDED.category,
       effort = EXCLUDED.effort,
       path = COALESCE(EXCLUDED.path, analytics.review_comments.path),
       line = COALESCE(EXCLUDED.line, analytics.review_comments.line),
       commit_sha = COALESCE(EXCLUDED.commit_sha, analytics.review_comments.commit_sha),
       updated_at = GREATEST(analytics.review_comments.updated_at, EXCLUDED.updated_at)
     RETURNING id::text`,
    [
      repositoryId,
      pullRequestId,
      comment.id,
      comment.nodeId,
      comment.source,
      comment.kind,
      comment.classificationSource,
      comment.author,
      comment.replyToId,
      comment.reviewId,
      sanitizeBodyExcerpt(comment.bodyExcerpt),
      comment.severity,
      comment.category,
      comment.effort,
      comment.path,
      comment.line,
      comment.commitSha,
      comment.createdAt,
      comment.updatedAt,
    ],
  );
  return returnedId(result);
}

export async function upsertReviewThread(
  client: PoolClient,
  repositoryId: string,
  pullRequestId: string,
  externalId: string,
  path: string | null,
  line: number | null,
  updatedAt: Date,
): Promise<string> {
  const result = await client.query<{ id: string }>(
    `INSERT INTO analytics.review_threads
       (repository_id, pull_request_id, external_id, path, line, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (external_id) DO UPDATE SET
       path = COALESCE(EXCLUDED.path, analytics.review_threads.path),
       line = COALESCE(EXCLUDED.line, analytics.review_threads.line),
       updated_at = GREATEST(analytics.review_threads.updated_at, EXCLUDED.updated_at)
     RETURNING id::text`,
    [repositoryId, pullRequestId, externalId, path, line, updatedAt],
  );
  return returnedId(result);
}

export async function linkThreadComment(
  client: PoolClient,
  threadId: string,
  reviewCommentId: string,
): Promise<void> {
  await client.query(
    `INSERT INTO analytics.review_thread_comment_refs (thread_id, review_comment_id)
     VALUES ($1, $2) ON CONFLICT DO NOTHING`,
    [threadId, reviewCommentId],
  );
}

export async function observeReviewThread(
  client: PoolClient,
  input: {
    threadId: string;
    observationHash: string;
    observedAt: Date;
    resolved: boolean;
    outdated: boolean;
  },
): Promise<void> {
  await client.query(
    `INSERT INTO analytics.review_thread_observations
       (thread_id, observation_hash, observed_at, last_observed_at, resolved, outdated)
     VALUES ($1, $2, $3, $3, $4, $5)
     ON CONFLICT (thread_id, observation_hash) DO UPDATE SET
       last_observed_at = GREATEST(
         analytics.review_thread_observations.last_observed_at,
         EXCLUDED.last_observed_at
       )`,
    [
      input.threadId,
      input.observationHash,
      input.observedAt,
      input.resolved,
      input.outdated,
    ],
  );
}

export async function observeFinding(
  client: PoolClient,
  findingCandidateId: string,
  input: FindingObservationInput,
): Promise<void> {
  await client.query(
    `INSERT INTO analytics.finding_observations
       (finding_candidate_id, observation_hash, observed_at, last_observed_at, external_updated_at,
        resolved, outdated, payload)
     VALUES ($1, $2, $3, $3, $4, $5, $6, $7)
     ON CONFLICT (finding_candidate_id, observation_hash) DO UPDATE SET
       last_observed_at = GREATEST(analytics.finding_observations.last_observed_at, EXCLUDED.last_observed_at)`,
    [
      findingCandidateId,
      input.observationHash,
      input.observedAt,
      input.externalUpdatedAt ?? null,
      input.resolved ?? null,
      input.outdated ?? null,
      JSON.stringify(input.payload ?? {}),
    ],
  );
}
