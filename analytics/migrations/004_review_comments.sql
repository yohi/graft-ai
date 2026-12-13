ALTER TABLE analytics.finding_candidates
  DROP CONSTRAINT finding_candidates_effort_check;
ALTER TABLE analytics.finding_candidates
  ADD CONSTRAINT finding_candidates_effort_check
  CHECK (effort IN ('trivial', 'small', 'medium', 'large', 'low', 'high', 'unknown'));

CREATE TABLE analytics.review_comments (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  repository_id bigint NOT NULL REFERENCES analytics.repositories(id),
  pull_request_id bigint NOT NULL REFERENCES analytics.pull_requests(id),
  external_id text NOT NULL,
  external_node_id text,
  source_kind text NOT NULL CHECK (source_kind IN ('inline', 'issue_comment')),
  comment_kind text NOT NULL CHECK (
    comment_kind IN ('inline_finding', 'review_summary', 'skip_notice', 'reply', 'discussion', 'unknown')
  ),
  classification_source text NOT NULL CHECK (classification_source IN ('coderabbit', 'unknown')),
  author text,
  reply_to_external_id text,
  review_external_id text,
  body_excerpt text,
  severity text,
  category text,
  effort text,
  path text,
  line integer,
  commit_sha text,
  created_at timestamptz,
  updated_at timestamptz NOT NULL,
  UNIQUE (source_kind, external_id)
);
CREATE INDEX review_comments_pr_kind_idx
  ON analytics.review_comments (pull_request_id, comment_kind, updated_at DESC);

CREATE TABLE analytics.review_thread_comment_refs (
  thread_id bigint NOT NULL REFERENCES analytics.review_threads(id),
  review_comment_id bigint NOT NULL REFERENCES analytics.review_comments(id),
  PRIMARY KEY (thread_id, review_comment_id)
);
