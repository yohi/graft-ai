import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import type { Pool } from "pg";
import { GitHubApiError, GitHubClient } from "./github-client.js";
import {
  parseReviewComment,
  type ParsedReviewComment,
} from "./review-parser.js";
import {
  createCollectionRun,
  finishCollectionRun,
  getRunningCollectionRun,
  linkThreadComment,
  observeFinding,
  observeReviewThread,
  reopenCollectionRun,
  updateCollectionRunProgress,
  upsertFindingCandidate,
  upsertPullRequest,
  upsertRepository,
  upsertReviewComment,
  upsertReviewSubmission,
  upsertReviewThread,
  withTransaction,
  type FindingCandidateInput,
  type PullRequestInput,
  type RepositoryInput,
} from "./store.js";

export interface PullRequestTarget {
  owner: string;
  repository: string;
  number: number;
}

export const INITIAL_PULL_REQUESTS: readonly PullRequestTarget[] = [
  { owner: "yohi", repository: "justice", number: 441 },
  { owner: "yohi", repository: "nexus", number: 387 },
  { owner: "yohi", repository: "shared-mfa-terraform", number: 81 },
  { owner: "yohi", repository: "dotfiles-ai", number: 205 },
  { owner: "yohi", repository: "agent-compass", number: 67 },
];

const COLLECTOR_ID = "github-review";
const MAX_REST_PAGES = 10;
const MAX_GRAPHQL_PAGES = 10;

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new GitHubApiError("schema");
  }
  return value as Record<string, unknown>;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function id(value: unknown): string | null {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0)
    return String(value);
  return text(value);
}

function date(value: unknown): Date | null {
  if (typeof value !== "string") return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function observedDate(): Date {
  return new Date();
}

function errorKind(error: unknown): string {
  return error instanceof GitHubApiError ? error.kind : "internal";
}

export function readGitHubToken(
  executablePath = process.env.GH_CLI_PATH ?? "/usr/bin/gh",
): string {
  try {
    if (!isAbsolute(executablePath)) throw new Error("invalid GitHub CLI path");
    const token = execFileSync(
      executablePath,
      ["auth", "token", "--hostname", "github.com"],
      {
        encoding: "utf8",
        timeout: 5_000,
        stdio: ["ignore", "pipe", "ignore"],
        maxBuffer: 16_384,
      },
    ).trim();
    if (!token) throw new Error("empty token");
    return token;
  } catch {
    throw new Error("GitHub CLI authentication is unavailable");
  }
}

function parseRepository(
  value: unknown,
  target: PullRequestTarget,
  observedAt: Date,
): RepositoryInput {
  const repo = record(value);
  if (repo["full_name"] !== `${target.owner}/${target.repository}`) {
    throw new GitHubApiError("schema");
  }
  return {
    host: "github.com",
    owner: target.owner,
    name: target.repository,
    externalNodeId: id(repo["node_id"]),
    createdAt: date(repo["created_at"]),
    updatedAt: date(repo["updated_at"]) ?? observedAt,
  };
}

function parsePullRequest(value: unknown, observedAt: Date): PullRequestInput {
  const pr = record(value);
  if (
    !Number.isSafeInteger(pr["number"]) ||
    typeof pr["title"] !== "string" ||
    typeof pr["state"] !== "string"
  ) {
    throw new GitHubApiError("schema");
  }
  const user =
    typeof pr["user"] === "object" && pr["user"] !== null
      ? record(pr["user"])
      : {};
  const base =
    typeof pr["base"] === "object" && pr["base"] !== null
      ? record(pr["base"])
      : {};
  const head =
    typeof pr["head"] === "object" && pr["head"] !== null
      ? record(pr["head"])
      : {};
  return {
    number: pr["number"] as number,
    externalNodeId: id(pr["node_id"]),
    title: pr["title"],
    author: text(user["login"]),
    state: pr["state"],
    reviewStatus: "unknown",
    createdAt: date(pr["created_at"]),
    updatedAt: date(pr["updated_at"]) ?? observedAt,
    closedAt: date(pr["closed_at"]),
    baseSha: typeof base["sha"] === "string" ? base["sha"] : null,
    headSha: typeof head["sha"] === "string" ? head["sha"] : null,
    observedAt,
  };
}

function parseSubmission(
  value: unknown,
  observedAt: Date,
): {
  externalId: string;
  author: string | null;
  state: string | null;
  commitSha: string | null;
  submittedAt: Date | null;
  updatedAt: Date;
} {
  const review = record(value);
  const externalId = id(review["id"]);
  if (!externalId) throw new GitHubApiError("schema");
  const user =
    typeof review["user"] === "object" && review["user"] !== null
      ? record(review["user"])
      : {};
  const submittedAt = date(review["submitted_at"]);
  return {
    externalId,
    author: text(user["login"]),
    state: text(review["state"]),
    commitSha: text(review["commit_id"]),
    submittedAt,
    updatedAt: submittedAt ?? observedAt,
  };
}

function hash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function candidateFromComment(
  comment: ParsedReviewComment,
): FindingCandidateInput {
  return {
    externalId: comment.id,
    externalNodeId: comment.nodeId,
    sourceKind: comment.source,
    author: comment.author,
    replyToExternalId: comment.replyToId,
    reviewExternalId: comment.reviewId,
    bodyExcerpt: comment.bodyExcerpt,
    severity: comment.severity ?? "unknown",
    category: comment.category,
    effort: comment.effort ?? "unknown",
    classificationSource: comment.classificationSource,
    path: comment.path,
    line: comment.line,
    originalCommitSha: comment.commitSha,
    createdAt: comment.createdAt,
    updatedAt: comment.updatedAt,
  };
}

async function storeComment(
  pool: Pool,
  repositoryId: string,
  pullRequestId: string,
  raw: unknown,
  source: "inline" | "issue_comment",
  observedAt: Date,
): Promise<{ kind: string; candidate: boolean }> {
  const comment = parseReviewComment(raw, source);
  await withTransaction(pool, async (client) => {
    const commentId = await upsertReviewComment(
      client,
      repositoryId,
      pullRequestId,
      comment,
    );
    const candidate =
      source === "inline" &&
      (comment.kind === "inline_finding" ||
        (comment.kind === "unknown" &&
          comment.classificationSource === "coderabbit"));
    if (candidate) {
      const candidateId = await upsertFindingCandidate(
        client,
        repositoryId,
        pullRequestId,
        candidateFromComment(comment),
      );
      await observeFinding(client, candidateId, {
        observationHash: hash({
          updatedAt: comment.updatedAt.toISOString(),
          bodyExcerpt: comment.bodyExcerpt,
          severity: comment.severity,
          category: comment.category,
          effort: comment.effort,
        }),
        observedAt,
        externalUpdatedAt: comment.updatedAt,
        payload: { commentKind: comment.kind },
      });
    }
    return commentId;
  });
  return {
    kind: comment.kind,
    candidate:
      source === "inline" &&
      (comment.kind === "inline_finding" ||
        (comment.kind === "unknown" &&
          comment.classificationSource === "coderabbit")),
  };
}

interface MutableCoverage {
  [key: string]: {
    status: "complete" | "partial" | "failed";
    records: number;
    pages: number;
    error?: string;
  };
}

async function saveProgress(
  pool: Pool,
  runId: string,
  checkpoint: Record<string, unknown>,
  coverage: MutableCoverage,
): Promise<void> {
  await updateCollectionRunProgress(pool, runId, checkpoint, coverage);
}

async function collectRestEndpoint(
  client: GitHubClient,
  pool: Pool,
  runId: string,
  checkpoint: Record<string, unknown>,
  coverage: MutableCoverage,
  endpointKey: string,
  url: string,
  consume: (item: unknown) => Promise<void>,
): Promise<void> {
  const saved = checkpoint[endpointKey];
  if (saved === true) return;
  const entry = coverage[endpointKey] ?? {
    status: "complete",
    records: 0,
    pages: 0,
  };
  coverage[endpointKey] = entry;
  try {
    const result = await client.paginate<unknown>(url, {
      maxPages: MAX_REST_PAGES,
      nextUrl: typeof saved === "string" ? saved : null,
      onPage: async (_pageUrl, items, nextUrl) => {
        let pageComplete = true;
        for (const item of items) {
          try {
            await consume(item);
            entry.records += 1;
          } catch (error) {
            entry.status = "partial";
            entry.error = errorKind(error);
            pageComplete = false;
          }
        }
        entry.pages += 1;
        if (pageComplete) {
          checkpoint[endpointKey] = nextUrl ?? true;
          if (nextUrl) entry.status = "partial";
        } else {
          checkpoint[endpointKey] = _pageUrl;
        }
        await saveProgress(pool, runId, checkpoint, coverage);
        if (!pageComplete) throw new GitHubApiError("schema");
      },
    });
    if (!result.complete) {
      entry.status = "partial";
      checkpoint[endpointKey] = result.nextUrl;
    } else {
      entry.status = "complete";
      delete entry.error;
      checkpoint[endpointKey] = true;
    }
    await saveProgress(pool, runId, checkpoint, coverage);
  } catch (error) {
    entry.status = "failed";
    entry.error = errorKind(error);
    await saveProgress(pool, runId, checkpoint, coverage);
  }
}

function expectedEndpointKeys(target: PullRequestTarget): string[] {
  const suffix = `${target.owner}/${target.repository}#${target.number}`;
  return [
    `repository:${target.owner}/${target.repository}`,
    `pull_request:${suffix}`,
    `reviews:${suffix}`,
    `inline:${suffix}`,
    `issue-comments:${suffix}`,
    `graphql:${suffix}`,
  ];
}

async function readReviewEvidence(
  pool: Pool,
  pullRequestId: string,
): Promise<{
  hasSkipNotice: boolean;
  hasReview: boolean;
  hasUnknown: boolean;
  findingCount: number;
}> {
  const result = await pool.query<{
    has_skip_notice: boolean;
    has_review: boolean;
    has_unknown: boolean;
    finding_count: string;
  }>(
    `SELECT
       EXISTS (
         SELECT 1 FROM analytics.review_comments
         WHERE pull_request_id = $1 AND comment_kind = 'skip_notice'
       ) AS has_skip_notice,
       (
         EXISTS (
           SELECT 1 FROM analytics.review_submissions
           WHERE pull_request_id = $1 AND author ILIKE '%coderabbit%'
         ) OR EXISTS (
           SELECT 1 FROM analytics.review_comments
           WHERE pull_request_id = $1 AND author ILIKE '%coderabbit%'
             AND comment_kind <> 'skip_notice'
         )
       ) AS has_review,
       EXISTS (
         SELECT 1 FROM analytics.review_comments
         WHERE pull_request_id = $1 AND comment_kind = 'unknown'
       ) AS has_unknown,
       (
         SELECT count(*)::text FROM analytics.finding_candidates
         WHERE pull_request_id = $1
       ) AS finding_count`,
    [pullRequestId],
  );
  const evidence = result.rows[0];
  if (!evidence) throw new Error("review evidence query returned no row");
  return {
    hasSkipNotice: evidence.has_skip_notice,
    hasReview: evidence.has_review,
    hasUnknown: evidence.has_unknown,
    findingCount: Number(evidence.finding_count),
  };
}

const THREADS_QUERY = `query ReviewThreads($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 100, after: $after) {
        nodes {
          id isResolved isOutdated path line
          comments(first: 100) {
            nodes { id databaseId body createdAt updatedAt path line originalCommit { oid }
              author { login } replyTo { databaseId } pullRequestReview { databaseId } }
            pageInfo { hasNextPage endCursor }
          }
        }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
}`;

const THREAD_COMMENTS_QUERY = `query ThreadComments($id: ID!, $after: String) {
  node(id: $id) {
    ... on PullRequestReviewThread {
      comments(first: 100, after: $after) {
        nodes { id databaseId body createdAt updatedAt path line originalCommit { oid }
          author { login } replyTo { databaseId } pullRequestReview { databaseId } }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
}`;

interface GraphQLComment {
  id: string;
  databaseId: number | null;
  body: string;
  createdAt: string;
  updatedAt: string;
  path: string | null;
  line: number | null;
  originalCommit: { oid: string } | null;
  author: { login: string } | null;
  replyTo: { databaseId: number } | null;
  pullRequestReview: { databaseId: number } | null;
}

interface GraphQLThread {
  id: string;
  isResolved: boolean;
  isOutdated: boolean;
  path: string;
  line: number | null;
  comments: {
    nodes: GraphQLComment[];
    pageInfo: { hasNextPage: boolean; endCursor: string | null };
  };
}

interface GraphQLThreadPage {
  repository: {
    pullRequest: {
      reviewThreads: {
        nodes: GraphQLThread[];
        pageInfo: { hasNextPage: boolean; endCursor: string | null };
      };
    } | null;
  } | null;
}

function normalizeGraphQLComment(
  comment: GraphQLComment,
): Record<string, unknown> {
  return {
    id: comment.databaseId ?? comment.id,
    node_id: comment.id,
    body: comment.body,
    createdAt: comment.createdAt,
    updatedAt: comment.updatedAt,
    path: comment.path,
    line: comment.line,
    originalCommit: comment.originalCommit,
    author: comment.author,
    replyToDatabaseId: comment.replyTo?.databaseId ?? null,
    pullRequestReviewDatabaseId: comment.pullRequestReview?.databaseId ?? null,
  };
}

async function collectThreads(
  client: GitHubClient,
  pool: Pool,
  runId: string,
  checkpoint: Record<string, unknown>,
  coverage: MutableCoverage,
  repositoryId: string,
  pullRequestId: string,
  target: PullRequestTarget,
  observedAt: Date,
): Promise<void> {
  const key = `graphql:${target.owner}/${target.repository}#${target.number}`;
  const saved = checkpoint[key];
  if (saved === true) return;
  const entry = coverage[key] ?? { status: "complete", records: 0, pages: 0 };
  coverage[key] = entry;
  let after = typeof saved === "string" ? saved : null;
  try {
    for (let pageIndex = 0; pageIndex < MAX_GRAPHQL_PAGES; pageIndex += 1) {
      const response = await client.postGraphQL<GraphQLThreadPage>(
        THREADS_QUERY,
        {
          owner: target.owner,
          name: target.repository,
          number: target.number,
          after,
        },
      );
      let parentPageIncomplete = response.errorsCount > 0;
      if (parentPageIncomplete) {
        entry.status = "partial";
        entry.error = "graphql_partial";
      }
      const threads = response.data.repository?.pullRequest?.reviewThreads;
      if (!threads) throw new GitHubApiError("schema");
      for (const thread of threads.nodes) {
        const threadId = await withTransaction(pool, async (db) => {
          const id = await upsertReviewThread(
            db,
            repositoryId,
            pullRequestId,
            thread.id,
            thread.path,
            thread.line,
            observedAt,
          );
          await observeReviewThread(db, {
            threadId: id,
            observationHash: hash({
              resolved: thread.isResolved,
              outdated: thread.isOutdated,
            }),
            observedAt,
            resolved: thread.isResolved,
            outdated: thread.isOutdated,
          });
          return id;
        });
        const threadCommentKey = `${key}:comments:${thread.id}`;
        const savedCommentAfter = checkpoint[threadCommentKey];
        let comments = thread.comments.nodes;
        let commentsPageInfo = thread.comments.pageInfo;
        if (typeof savedCommentAfter === "string") {
          const resumed = await client.postGraphQL<{
            node: {
              comments: {
                nodes: GraphQLComment[];
                pageInfo: { hasNextPage: boolean; endCursor: string | null };
              };
            } | null;
          }>(THREAD_COMMENTS_QUERY, {
            id: thread.id,
            after: savedCommentAfter,
          });
          if (resumed.errorsCount || !resumed.data.node) {
            entry.status = "partial";
            entry.error = resumed.errorsCount ? "graphql_partial" : "schema";
            parentPageIncomplete = true;
            continue;
          }
          comments = resumed.data.node.comments.nodes;
          commentsPageInfo = resumed.data.node.comments.pageInfo;
        }

        let childComplete = savedCommentAfter === true;
        for (let commentPage = 0; !childComplete; commentPage += 1) {
          let commentPageComplete = true;
          for (const rawComment of comments) {
            try {
              const parsed = parseReviewComment(
                normalizeGraphQLComment(rawComment),
                "inline",
              );
              await withTransaction(pool, async (db) => {
                const commentId = await upsertReviewComment(
                  db,
                  repositoryId,
                  pullRequestId,
                  parsed,
                );
                await linkThreadComment(db, threadId, commentId);
                if (
                  parsed.kind === "inline_finding" ||
                  (parsed.kind === "unknown" &&
                    parsed.classificationSource === "coderabbit")
                ) {
                  const candidateId = await upsertFindingCandidate(
                    db,
                    repositoryId,
                    pullRequestId,
                    candidateFromComment(parsed),
                  );
                  await observeFinding(db, candidateId, {
                    observationHash: hash({
                      updatedAt: parsed.updatedAt.toISOString(),
                      bodyExcerpt: parsed.bodyExcerpt,
                      severity: parsed.severity,
                      category: parsed.category,
                      effort: parsed.effort,
                    }),
                    observedAt,
                    externalUpdatedAt: parsed.updatedAt,
                    resolved: thread.isResolved,
                    outdated: thread.isOutdated,
                  });
                }
                });
              entry.records += 1;
            } catch (error) {
              entry.status = "partial";
              entry.error = errorKind(error);
              commentPageComplete = false;
            }
          }
          if (!commentPageComplete) {
            parentPageIncomplete = true;
            break;
          }
          const pageInfo = commentsPageInfo;
          if (!pageInfo.hasNextPage || !pageInfo.endCursor) {
            checkpoint[threadCommentKey] = true;
            await saveProgress(pool, runId, checkpoint, coverage);
            childComplete = true;
            break;
          }
          if (commentPage + 1 >= MAX_GRAPHQL_PAGES) {
            checkpoint[threadCommentKey] = pageInfo.endCursor;
            entry.status = "partial";
            entry.error = "page_limit";
            parentPageIncomplete = true;
            await saveProgress(pool, runId, checkpoint, coverage);
            break;
          }
          checkpoint[threadCommentKey] = pageInfo.endCursor;
          await saveProgress(pool, runId, checkpoint, coverage);
          const commentResponse = await client.postGraphQL<{
            node: {
              comments: {
                nodes: GraphQLComment[];
                pageInfo: { hasNextPage: boolean; endCursor: string | null };
              };
            } | null;
          }>(THREAD_COMMENTS_QUERY, {
            id: thread.id,
            after: pageInfo.endCursor,
          });
          if (commentResponse.errorsCount || !commentResponse.data.node) {
            entry.status = "partial";
            entry.error = commentResponse.errorsCount
              ? "graphql_partial"
              : "schema";
            parentPageIncomplete = true;
            break;
          }
          comments = commentResponse.data.node.comments.nodes;
          commentsPageInfo = commentResponse.data.node.comments.pageInfo;
        }
        if (!childComplete) parentPageIncomplete = true;
      }
      entry.pages += 1;
      const pageInfo = threads.pageInfo;
      if (parentPageIncomplete) {
        if (after) checkpoint[key] = after;
        else delete checkpoint[key];
        entry.status = "partial";
        await saveProgress(pool, runId, checkpoint, coverage);
        break;
      }
      if (!pageInfo.hasNextPage || !pageInfo.endCursor) {
        checkpoint[key] = true;
        entry.status = "complete";
        delete entry.error;
        break;
      }
      if (pageIndex + 1 >= MAX_GRAPHQL_PAGES) {
        checkpoint[key] = pageInfo.endCursor;
        entry.status = "partial";
        entry.error = "page_limit";
        break;
      }
      after = pageInfo.endCursor;
      checkpoint[key] = after;
      await saveProgress(pool, runId, checkpoint, coverage);
    }
    await saveProgress(pool, runId, checkpoint, coverage);
  } catch (error) {
    entry.status = "failed";
    entry.error = errorKind(error);
    await saveProgress(pool, runId, checkpoint, coverage);
  }
}

export async function collectGitHubReviews(
  pool: Pool,
  client: GitHubClient,
  targets: readonly PullRequestTarget[] = INITIAL_PULL_REQUESTS,
  observedAt = observedDate(),
): Promise<{
  runId: string;
  status: "succeeded" | "partial" | "failed";
  coverage: MutableCoverage;
}> {
  let running = await getRunningCollectionRun(pool, COLLECTOR_ID);
  if (running) await reopenCollectionRun(pool, running.id);
  let checkpoint = running?.checkpoint ?? {};
  const coverage: MutableCoverage =
    (running?.coverage as MutableCoverage | undefined) ?? {};
  let runId = running?.id;
  if (!runId) {
    runId = randomUUID();
    await withTransaction(pool, async (db) => {
      await createCollectionRun(db, COLLECTOR_ID, observedAt, runId);
    });
  }

  const expectedRunEndpoints = targets.flatMap(expectedEndpointKeys);
  for (const target of targets) {
    const repoKey = `repository:${target.owner}/${target.repository}`;
    let repositoryId: string | null = null;
    if (checkpoint[repoKey] !== true) {
      try {
        const rawRepo = await client.getJson<unknown>(
          `/repos/${target.owner}/${target.repository}`,
        );
        const repository = parseRepository(rawRepo, target, observedAt);
        repositoryId = await withTransaction(pool, (db) =>
          upsertRepository(db, repository),
        );
        checkpoint[repoKey] = true;
        coverage[repoKey] = { status: "complete", records: 1, pages: 1 };
        await saveProgress(pool, runId, checkpoint, coverage);
      } catch (error) {
        coverage[repoKey] = {
          status: "failed",
          records: 0,
          pages: 0,
          error: errorKind(error),
        };
        await saveProgress(pool, runId, checkpoint, coverage);
        continue;
      }
    } else {
      const existing = await pool.query<{ id: string }>(
        "SELECT id::text FROM analytics.repositories WHERE host = 'github.com' AND owner = $1 AND name = $2",
        [target.owner, target.repository],
      );
      repositoryId = existing.rows[0]?.id ?? null;
    }
    if (!repositoryId) continue;

    const prKey = `pull_request:${target.owner}/${target.repository}#${target.number}`;
    let pullRequestId: string | null = null;
    if (checkpoint[prKey] !== true) {
      try {
        const rawPr = await client.getJson<unknown>(
          `/repos/${target.owner}/${target.repository}/pulls/${target.number}`,
        );
        const pullRequest = parsePullRequest(rawPr, observedAt);
        if (pullRequest.number !== target.number)
          throw new GitHubApiError("schema");
        pullRequestId = await withTransaction(pool, (db) =>
          upsertPullRequest(db, repositoryId!, pullRequest),
        );
        checkpoint[prKey] = true;
        coverage[prKey] = { status: "complete", records: 1, pages: 1 };
        await saveProgress(pool, runId, checkpoint, coverage);
      } catch (error) {
        coverage[prKey] = {
          status: "failed",
          records: 0,
          pages: 0,
          error: errorKind(error),
        };
        await saveProgress(pool, runId, checkpoint, coverage);
        continue;
      }
    } else {
      const existing = await pool.query<{ id: string }>(
        "SELECT p.id::text FROM analytics.pull_requests p JOIN analytics.repositories r ON r.id = p.repository_id WHERE r.owner = $1 AND r.name = $2 AND p.number = $3",
        [target.owner, target.repository, target.number],
      );
      pullRequestId = existing.rows[0]?.id ?? null;
    }
    if (!pullRequestId) continue;

    await collectRestEndpoint(
      client,
      pool,
      runId,
      checkpoint,
      coverage,
      `reviews:${target.owner}/${target.repository}#${target.number}`,
      `/repos/${target.owner}/${target.repository}/pulls/${target.number}/reviews?per_page=100&page=1`,
      async (raw) => {
        const submission = parseSubmission(raw, observedAt);
        await withTransaction(pool, (db) =>
          upsertReviewSubmission(db, repositoryId!, pullRequestId!, submission),
        );
      },
    );
    await collectRestEndpoint(
      client,
      pool,
      runId,
      checkpoint,
      coverage,
      `inline:${target.owner}/${target.repository}#${target.number}`,
      `/repos/${target.owner}/${target.repository}/pulls/${target.number}/comments?per_page=100&page=1`,
      async (raw) => {
        await storeComment(
          pool,
          repositoryId!,
          pullRequestId!,
          raw,
          "inline",
          observedAt,
        );
      },
    );
    await collectRestEndpoint(
      client,
      pool,
      runId,
      checkpoint,
      coverage,
      `issue-comments:${target.owner}/${target.repository}#${target.number}`,
      `/repos/${target.owner}/${target.repository}/issues/${target.number}/comments?per_page=100&page=1`,
      async (raw) => {
        await storeComment(
          pool,
          repositoryId!,
          pullRequestId!,
          raw,
          "issue_comment",
          observedAt,
        );
      },
    );
    await collectThreads(
      client,
      pool,
      runId,
      checkpoint,
      coverage,
      repositoryId,
      pullRequestId,
      target,
      observedAt,
    );

    const isPartial = expectedEndpointKeys(target).some(
      (key) => coverage[key]?.status !== "complete",
    );
    const evidence = await readReviewEvidence(pool, pullRequestId);
    const reviewStatus: PullRequestInput["reviewStatus"] = isPartial
      ? "partial"
      : evidence.hasSkipNotice
        ? "skip"
        : evidence.hasUnknown && evidence.findingCount === 0
          ? "unknown"
          : !evidence.hasReview
            ? "not_reviewed"
            : evidence.findingCount > 0
              ? "findings"
              : "no_findings";
    await pool.query(
      "UPDATE analytics.pull_requests SET review_status = $2 WHERE id = $1",
      [pullRequestId, reviewStatus],
    );
  }

  const incomplete = expectedRunEndpoints.some(
    (key) => coverage[key]?.status !== "complete",
  );
  const status = targets.length === 0
    ? "failed"
    : incomplete
    ? "partial"
    : "succeeded";
  await withTransaction(pool, (db) =>
    finishCollectionRun(db, runId!, {
      status,
      finishedAt: new Date(),
      coverage,
      checkpoint,
      ...(status === "failed" ? { errorCode: "no_targets" } : {}),
    }),
  );
  return { runId, status, coverage };
}

export async function collectGitHubFromCli(
  pool: Pool,
  targets: readonly PullRequestTarget[] = INITIAL_PULL_REQUESTS,
): Promise<{
  runId: string;
  status: "succeeded" | "partial" | "failed";
  coverage: MutableCoverage;
}> {
  return collectGitHubReviews(
    pool,
    new GitHubClient(readGitHubToken()),
    targets,
  );
}
