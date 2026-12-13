import assert from "node:assert/strict";
import test from "node:test";
import { parseReviewComment } from "../src/review-parser.js";

test("extracts CodeRabbit fields without inventing values for unknown classifications", () => {
  const parsed = parseReviewComment(
    {
      id: 123,
      node_id: "IC_kwDOsynthetic",
      user: { login: "coderabbitai[bot]" },
      body: "## [Bug]\n**Severity:** High\n**Category:** Error Handling\n**Effort:** Small\nFinding text",
      path: "src/example.ts",
      line: 42,
      original_commit_id: "abc123",
      pull_request_review_id: 987,
      created_at: "2026-12-13T01:00:00Z",
      updated_at: "2026-12-13T01:00:00Z",
    },
    "inline",
  );
  assert.equal(parsed.id, "123");
  assert.equal(parsed.kind, "inline_finding");
  assert.equal(parsed.severity, "high");
  assert.equal(parsed.category, "Error Handling");
  assert.equal(parsed.effort, "small");
  assert.equal(parsed.path, "src/example.ts");
  assert.equal(parsed.line, 42);
  assert.equal(parsed.reviewId, "987");
});

test("distinguishes replies, review summaries, skips, and unknown bot formats", () => {
  const parse = (id: number, body: string, extra: object = {}) =>
    parseReviewComment(
      {
        id,
        user: { login: "coderabbitai[bot]" },
        body,
        created_at: "2026-12-13T01:00:00Z",
        updated_at: "2026-12-13T01:00:00Z",
        ...extra,
      },
      "issue_comment",
    );
  assert.equal(parse(1, "Review skipped: no changes").kind, "skip_notice");
  assert.equal(
    parse(2, "## Review Summary\nLooks good").kind,
    "review_summary",
  );
  assert.equal(parse(3, "Reply", { in_reply_to_id: 9 }).kind, "reply");
  assert.equal(parse(4, "Unrecognized generated format").kind, "unknown");
  assert.equal(parse(4, "Unrecognized generated format").severity, null);
});

test("redacts obvious secrets and personal addresses from retained excerpts", () => {
  const parsed = parseReviewComment(
    {
      id: 5,
      user: { login: "coderabbitai[bot]" },
      body: "## [Bug]\nToken Bearer abc123456 and token ghp_abcdefghijklmnopqrstuvwxyz123456 user@example.com",
      created_at: "2026-12-13T01:00:00Z",
      updated_at: "2026-12-13T01:00:00Z",
    },
    "inline",
  );
  assert.doesNotMatch(
    parsed.bodyExcerpt ?? "",
    /abc123456|ghp_|\buser@example.com\b/,
  );
});

test("rejects malformed external comment identities", () => {
  assert.throws(
    () => parseReviewComment({ body: "no id" }, "inline"),
    /invalid GitHub comment schema/,
  );
});
