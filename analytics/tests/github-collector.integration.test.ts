import assert from "node:assert/strict";
import test from "node:test";
import { createPool } from "../src/database.js";
import {
  collectGitHubReviews,
  type PullRequestTarget,
} from "../src/github-collector.js";
import { GitHubClient } from "../src/github-client.js";
import { withTransaction } from "../src/store.js";

const runIntegration = process.env["ANALYTICS_TEST_DATABASE"] === "1";
const target: PullRequestTarget = {
  owner: "analytics-fixture",
  repository: "github-collector",
  number: 9,
};

function json(body: unknown, headers: HeadersInit = {}): Response {
  return new Response(JSON.stringify(body), { status: 200, headers });
}

test(
  "resumes GraphQL-only after failure and retains findings and complete run status",
  { skip: !runIntegration },
  async () => {
    const collector = await createPool("collector");
    // Only runs started within the last 24 hours of the database's now() are
    // resumed, so derive the run times from that clock rather than a fixed date.
    const clock = await collector.query<{ now: Date }>("SELECT now() AS now");
    const observedAt = clock.rows[0]!.now;
    let graphqlRequests = 0;
    let commentPageTwoRequests = 0;
    const commentPageCursors: Array<string | null> = [];
    const restRequests = new Map<string, number>();
    const inline = {
      id: 500,
      node_id: "PRRC_fixture_500",
      user: { login: "coderabbitai[bot]" },
      body: "## [Bug]\n**Severity:** High\n**Category:** Correctness\n**Effort:** Small\nSynthetic finding",
      path: "src/sample.ts",
      line: 8,
      original_commit_id: "fixture-sha",
      pull_request_review_id: 700,
      created_at: "2026-12-13T02:00:00Z",
      updated_at: "2026-12-13T02:00:00Z",
    };
    const issueComment = {
      id: 501,
      node_id: "IC_fixture_501",
      user: { login: "coderabbitai[bot]" },
      body: "Review skipped: no changes",
      created_at: "2026-12-13T02:01:00Z",
      updated_at: "2026-12-13T02:01:00Z",
    };
    const review = {
      id: 700,
      user: { login: "coderabbitai[bot]" },
      state: "COMMENTED",
      commit_id: "fixture-sha",
      submitted_at: "2026-12-13T02:00:00Z",
    };
    const graphqlComments = (start: number, count: number) =>
      Array.from({ length: count }, (_, index) => {
        const databaseId = start + index;
        const isFinding = databaseId === 500;
        return {
          id: `PRRC_fixture_${databaseId}`,
          databaseId,
          body: isFinding ? inline.body : "Synthetic discussion",
          createdAt: "2026-12-13T02:00:00Z",
          updatedAt: "2026-12-13T02:00:00Z",
          path: isFinding ? inline.path : "src/sample.ts",
          line: isFinding ? inline.line : null,
          originalCommit: { oid: "fixture-sha" },
          author: { login: isFinding ? "coderabbitai[bot]" : "fixture-user" },
          replyTo: null,
          pullRequestReview: { databaseId: 700 },
        };
      });
    const graphqlThread = {
      id: "PRRT_fixture_1",
      isResolved: true,
      isOutdated: false,
      path: "src/sample.ts",
      line: 8,
      updatedAt: "2026-12-13T02:05:00Z",
      comments: {
        nodes: graphqlComments(500, 100),
        pageInfo: {
          hasNextPage: true,
          endCursor: "comment-cursor-1",
        },
      },
    };
    const client = new GitHubClient(
      "synthetic-token",
      async (input, init) => {
        const url = new URL(String(input));
        if (init?.method === "POST") {
          const query = JSON.parse(String(init.body)) as { query: string };
          if (query.query.includes("ReviewThreads")) {
            graphqlRequests += 1;
            return json({
              data: {
                repository: {
                  pullRequest: {
                    reviewThreads: {
                      nodes: [graphqlThread],
                      pageInfo: { hasNextPage: false, endCursor: null },
                    },
                  },
                },
              },
            });
          }
          if (query.query.includes("ThreadComments")) {
            const variables = JSON.parse(String(init.body)) as {
              variables: { after: string | null };
            };
            const cursor = variables.variables.after;
            commentPageCursors.push(cursor);
            if (cursor === "comment-cursor-1") {
              return json({
                data: {
                  node: {
                    comments: {
                      nodes: graphqlComments(600, 100),
                      pageInfo: {
                        hasNextPage: true,
                        endCursor: "comment-cursor-2",
                      },
                    },
                  },
                },
              });
            }
            if (cursor === "comment-cursor-2") {
              commentPageTwoRequests += 1;
              if (commentPageTwoRequests <= 3)
                return new Response("temporary GraphQL failure", {
                  status: 500,
                });
              return json({
                data: {
                  node: {
                    comments: {
                      nodes: graphqlComments(700, 1),
                      pageInfo: { hasNextPage: false, endCursor: null },
                    },
                  },
                },
              });
            }
            throw new Error(`unexpected comment cursor: ${cursor}`);
          }
          throw new Error("unexpected GraphQL query");
        }
        restRequests.set(
          url.pathname,
          (restRequests.get(url.pathname) ?? 0) + 1,
        );
        if (url.pathname === "/repos/analytics-fixture/github-collector") {
          return json({
            full_name: "analytics-fixture/github-collector",
            node_id: "R_fixture",
            created_at: "2026-12-01T00:00:00Z",
            updated_at: "2026-12-13T00:00:00Z",
          });
        }
        if (url.pathname.endsWith("/pulls/9")) {
          return json({
            number: 9,
            node_id: "PR_fixture_9",
            title: "Synthetic fixture PR",
            state: "closed",
            user: { login: "fixture-user" },
            created_at: "2026-12-01T00:00:00Z",
            updated_at: "2026-12-13T00:00:00Z",
            closed_at: "2026-12-10T00:00:00Z",
            base: { sha: "base-sha" },
            head: { sha: "head-sha" },
          });
        }
        if (url.pathname.endsWith("/pulls/9/reviews")) return json([review]);
        if (url.pathname.endsWith("/pulls/9/comments")) return json([inline]);
        if (url.pathname.endsWith("/issues/9/comments"))
          return json([issueComment]);
        throw new Error("unexpected REST endpoint");
      },
      15_000,
      async () => {},
    );

    const runIds: string[] = [];
    try {
      const first = await collectGitHubReviews(
        collector,
        client,
        [target],
        observedAt,
      );
      runIds.push(first.runId);
      const second = await collectGitHubReviews(
        collector,
        client,
        [target],
        new Date(observedAt.getTime() + 10 * 60 * 1000),
      );
      runIds.push(second.runId);
      assert.equal(first.status, "partial");
      assert.equal(
        commentPageCursors[4],
        "comment-cursor-2",
        "resume must start after the last persisted comment page",
      );
      assert.equal(second.status, "succeeded");
      assert.equal(graphqlRequests, 2);
      assert.equal(
        restRequests.get("/repos/analytics-fixture/github-collector"),
        1,
      );
      assert.equal(
        restRequests.get("/repos/analytics-fixture/github-collector/pulls/9"),
        1,
      );
      assert.equal(
        [...restRequests.entries()]
          .filter(
            ([path]) =>
              path.includes("/pulls/9/") || path.includes("/issues/9/"),
          )
          .reduce((total, [, count]) => total + count, 0),
        3,
      );
      const summary = await collector.query<{
        review_status: string;
        review_count: string;
        comment_count: string;
        candidate_count: string;
        thread_count: string;
      }>(
        `SELECT p.review_status,
          (SELECT count(*)::text FROM analytics.review_submissions WHERE pull_request_id = p.id) AS review_count,
          (SELECT count(*)::text FROM analytics.review_comments WHERE pull_request_id = p.id) AS comment_count,
          (SELECT count(*)::text FROM analytics.finding_candidates WHERE pull_request_id = p.id) AS candidate_count,
          (SELECT count(*)::text FROM analytics.review_threads WHERE pull_request_id = p.id) AS thread_count
         FROM analytics.pull_requests p JOIN analytics.repositories r ON r.id = p.repository_id
         WHERE r.owner = $1 AND r.name = $2 AND p.number = $3`,
        [target.owner, target.repository, target.number],
      );
      assert.deepEqual(summary.rows[0], {
        review_status: "skip",
        review_count: "1",
        comment_count: "202",
        candidate_count: "1",
        thread_count: "1",
      });
    } finally {
      await withTransaction(collector, async (client) => {
        await client.query(
          "DELETE FROM analytics.collection_runs WHERE id = ANY($1::uuid[])",
          [runIds],
        );
        await client.query(
          `DELETE FROM analytics.review_thread_comment_refs
           WHERE thread_id IN (SELECT id FROM analytics.review_threads
             WHERE pull_request_id IN (SELECT p.id FROM analytics.pull_requests p
               JOIN analytics.repositories r ON r.id = p.repository_id WHERE r.owner = $1 AND r.name = $2))`,
          [target.owner, target.repository],
        );
        await client.query(
          `DELETE FROM analytics.review_thread_observations
           WHERE thread_id IN (SELECT id FROM analytics.review_threads
             WHERE pull_request_id IN (SELECT p.id FROM analytics.pull_requests p
               JOIN analytics.repositories r ON r.id = p.repository_id WHERE r.owner = $1 AND r.name = $2))`,
          [target.owner, target.repository],
        );
        await client.query(
          `DELETE FROM analytics.review_threads WHERE pull_request_id IN
           (SELECT p.id FROM analytics.pull_requests p JOIN analytics.repositories r ON r.id = p.repository_id
            WHERE r.owner = $1 AND r.name = $2)`,
          [target.owner, target.repository],
        );
        await client.query(
          `DELETE FROM analytics.review_thread_comments WHERE finding_candidate_id IN
           (SELECT c.id FROM analytics.finding_candidates c JOIN analytics.repositories r ON r.id = c.repository_id
            WHERE r.owner = $1 AND r.name = $2)`,
          [target.owner, target.repository],
        );
        await client.query(
          `DELETE FROM analytics.finding_observations WHERE finding_candidate_id IN
           (SELECT c.id FROM analytics.finding_candidates c JOIN analytics.repositories r ON r.id = c.repository_id
            WHERE r.owner = $1 AND r.name = $2)`,
          [target.owner, target.repository],
        );
        await client.query(
          `DELETE FROM analytics.review_comments WHERE repository_id IN
           (SELECT id FROM analytics.repositories WHERE owner = $1 AND name = $2)`,
          [target.owner, target.repository],
        );
        await client.query(
          `DELETE FROM analytics.finding_candidates WHERE repository_id IN
           (SELECT id FROM analytics.repositories WHERE owner = $1 AND name = $2)`,
          [target.owner, target.repository],
        );
        await client.query(
          `DELETE FROM analytics.review_submissions WHERE repository_id IN
           (SELECT id FROM analytics.repositories WHERE owner = $1 AND name = $2)`,
          [target.owner, target.repository],
        );
        await client.query(
          `DELETE FROM analytics.pull_requests WHERE repository_id IN
           (SELECT id FROM analytics.repositories WHERE owner = $1 AND name = $2)`,
          [target.owner, target.repository],
        );
        await client.query(
          "DELETE FROM analytics.repositories WHERE owner = $1 AND name = $2",
          [target.owner, target.repository],
        );
      });
      await collector.end();
    }
  },
);
