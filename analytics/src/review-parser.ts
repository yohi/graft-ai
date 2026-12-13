export type ReviewCommentKind =
  | "inline_finding"
  | "review_summary"
  | "skip_notice"
  | "reply"
  | "discussion"
  | "unknown";

export type ReviewCommentSource = "inline" | "issue_comment";
export type ParsedSeverity =
  "critical" | "high" | "medium" | "low" | "info" | "unknown";
export type ParsedEffort =
  "trivial" | "small" | "medium" | "large" | "low" | "high" | "unknown";

export interface ParsedReviewComment {
  id: string;
  nodeId: string | null;
  author: string | null;
  kind: ReviewCommentKind;
  classificationSource: "coderabbit" | "unknown";
  source: ReviewCommentSource;
  replyToId: string | null;
  reviewId: string | null;
  bodyExcerpt: string | null;
  severity: ParsedSeverity | null;
  category: string | null;
  effort: ParsedEffort | null;
  path: string | null;
  line: number | null;
  commitSha: string | null;
  createdAt: Date | null;
  updatedAt: Date;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function externalId(value: unknown): string | null {
  if (typeof value === "string" && value.trim()) return value;
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0)
    return String(value);
  return null;
}

function dateValue(value: unknown): Date | null {
  if (typeof value !== "string" || !value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function labelValue(body: string, label: string): string | null {
  const pattern = new RegExp(
    `^\\s*\\*{0,2}\\s*(?:${label})\\*{0,2}\\s*:\\s*\\*{0,2}\\s*(.*?)\\s*\\*{0,2}\\s*$`,
    "i",
  );
  const match = body
    .split(/\r?\n/)
    .map((line) => pattern.exec(line.trim()))
    .find(Boolean);
  return (
    match?.[1]
      ?.replace(/[*`_]/g, "")
      .trim()
      .replace(/^[^\p{L}\p{N}]+/u, "") || null
  );
}

function severityValue(body: string): ParsedSeverity | null {
  const value = labelValue(body, "severity|priority");
  if (!value) return null;
  const normalized = value.toLowerCase();
  return ["critical", "high", "medium", "low", "info"].includes(normalized)
    ? (normalized as ParsedSeverity)
    : "unknown";
}

function effortValue(body: string): ParsedEffort | null {
  const value = labelValue(body, "effort");
  if (!value) return null;
  const normalized = value.toLowerCase();
  return ["trivial", "small", "medium", "large", "low", "high"].includes(
    normalized,
  )
    ? (normalized as ParsedEffort)
    : "unknown";
}

function redactExcerpt(body: string): string {
  return body
    .replace(/\bBearer\s+\S+/gi, "Bearer [REDACTED]")
    .replace(
      /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
      "[REDACTED]",
    )
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[REDACTED_EMAIL]")
    .slice(0, 1_000);
}

export function parseReviewComment(
  value: unknown,
  source: ReviewCommentSource,
): ParsedReviewComment {
  if (!isRecord(value)) throw new Error("invalid GitHub comment schema");
  const id = externalId(value["id"] ?? value["databaseId"]);
  const user = isRecord(value["user"])
    ? value["user"]
    : isRecord(value["author"])
      ? value["author"]
      : null;
  const author =
    typeof user?.["login"] === "string"
      ? user["login"]
      : typeof user?.["name"] === "string"
        ? user["name"]
        : null;
  const body = typeof value["body"] === "string" ? value["body"] : "";
  const createdAt = dateValue(value["created_at"] ?? value["createdAt"]);
  const updatedAt =
    dateValue(value["updated_at"] ?? value["updatedAt"]) ?? createdAt;
  if (!id || !updatedAt) throw new Error("invalid GitHub comment schema");

  const isCodeRabbit = author?.toLowerCase().includes("coderabbit") ?? false;
  const replyToId = externalId(
    value["in_reply_to_id"] ?? value["replyToDatabaseId"],
  );
  const skip =
    /\b(?:review|code review)\s+(?:was\s+)?skipp?ed\b|\bskip\s+notice\b/i.test(
      body,
    );
  const summary = /^\s{0,3}#{1,4}\s*(?:review\s+)?summary\b/im.test(body);
  const severity = severityValue(body);
  const category = labelValue(body, "category|type");
  const effort = effortValue(body);
  const structuredFinding =
    /^\s{0,3}#{1,4}\s*\[(?:bug|issue|security|performance|maintainability)\]/im.test(
      body,
    ) ||
    severity !== null ||
    category !== null ||
    effort !== null;

  let kind: ReviewCommentKind;
  if (skip) kind = "skip_notice";
  else if (replyToId) kind = "reply";
  else if (summary) kind = "review_summary";
  else if (isCodeRabbit && source === "inline" && structuredFinding)
    kind = "inline_finding";
  else if (isCodeRabbit) kind = "unknown";
  else kind = source === "inline" ? "discussion" : "discussion";

  const lineValue = value["line"] ?? value["originalLine"];
  const line =
    typeof lineValue === "number" &&
    Number.isSafeInteger(lineValue) &&
    lineValue >= 0
      ? lineValue
      : null;
  const reviewId = externalId(
    value["pull_request_review_id"] ?? value["pullRequestReviewDatabaseId"],
  );
  const commitSha =
    typeof value["original_commit_id"] === "string"
      ? value["original_commit_id"]
      : isRecord(value["originalCommit"]) &&
          typeof value["originalCommit"]["oid"] === "string"
        ? value["originalCommit"]["oid"]
        : null;

  return {
    id,
    nodeId: externalId(value["node_id"] ?? value["id"]),
    author,
    kind,
    classificationSource: isCodeRabbit ? "coderabbit" : "unknown",
    source,
    replyToId,
    reviewId,
    bodyExcerpt: body ? redactExcerpt(body) : null,
    severity,
    category,
    effort,
    path: typeof value["path"] === "string" ? value["path"] : null,
    line,
    commitSha,
    createdAt,
    updatedAt,
  };
}
