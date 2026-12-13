CREATE TABLE analytics.collection_runs (
  id uuid PRIMARY KEY,
  collector text NOT NULL,
  status text NOT NULL CHECK (status IN ('running', 'succeeded', 'partial', 'failed', 'blocked')),
  started_at timestamptz NOT NULL,
  finished_at timestamptz,
  coverage jsonb NOT NULL DEFAULT '{}'::jsonb,
  checkpoint jsonb NOT NULL DEFAULT '{}'::jsonb,
  error_code text,
  error_summary text,
  CHECK ((status = 'running') = (finished_at IS NULL))
);
CREATE INDEX collection_runs_collector_started_idx
  ON analytics.collection_runs (collector, started_at DESC);

CREATE TABLE analytics.repositories (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  host text NOT NULL,
  owner text NOT NULL,
  name text NOT NULL,
  external_node_id text,
  created_at timestamptz,
  updated_at timestamptz NOT NULL,
  UNIQUE (host, owner, name)
);

CREATE TABLE analytics.pull_requests (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  repository_id bigint NOT NULL REFERENCES analytics.repositories(id),
  number integer NOT NULL CHECK (number > 0),
  external_node_id text,
  title text NOT NULL,
  author text,
  state text NOT NULL,
  review_status text NOT NULL DEFAULT 'unknown' CHECK (
    review_status IN ('not_reviewed', 'skip', 'observed', 'no_findings', 'findings', 'partial', 'unknown')
  ),
  created_at timestamptz,
  updated_at timestamptz NOT NULL,
  closed_at timestamptz,
  base_sha text,
  head_sha text,
  observed_at timestamptz NOT NULL,
  UNIQUE (repository_id, number)
);
CREATE INDEX pull_requests_repository_updated_idx
  ON analytics.pull_requests (repository_id, updated_at DESC);

CREATE TABLE analytics.review_submissions (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  repository_id bigint NOT NULL REFERENCES analytics.repositories(id),
  pull_request_id bigint NOT NULL REFERENCES analytics.pull_requests(id),
  external_id text NOT NULL UNIQUE,
  author text,
  state text,
  commit_sha text,
  submitted_at timestamptz,
  updated_at timestamptz NOT NULL
);

CREATE TABLE analytics.finding_candidates (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  repository_id bigint NOT NULL REFERENCES analytics.repositories(id),
  pull_request_id bigint NOT NULL REFERENCES analytics.pull_requests(id),
  external_id text NOT NULL,
  external_node_id text,
  source_kind text NOT NULL CHECK (source_kind IN ('inline', 'issue_comment', 'review_summary', 'unknown')),
  author text,
  reply_to_external_id text,
  review_external_id text,
  thread_external_id text,
  body_excerpt text,
  severity text CHECK (severity IN ('critical', 'high', 'medium', 'low', 'info', 'unknown')),
  category text,
  effort text CHECK (effort IN ('trivial', 'small', 'medium', 'large', 'unknown')),
  classification_source text NOT NULL CHECK (classification_source IN ('coderabbit', 'heuristic', 'unknown')),
  path text,
  line integer,
  original_commit_sha text,
  created_at timestamptz,
  updated_at timestamptz NOT NULL,
  UNIQUE (source_kind, external_id)
);
CREATE INDEX finding_candidates_pr_idx
  ON analytics.finding_candidates (pull_request_id, severity, category, effort);

CREATE TABLE analytics.finding_observations (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  finding_candidate_id bigint NOT NULL REFERENCES analytics.finding_candidates(id),
  observation_hash text NOT NULL,
  observed_at timestamptz NOT NULL,
  external_updated_at timestamptz,
  resolved boolean,
  outdated boolean,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  UNIQUE (finding_candidate_id, observation_hash)
);

CREATE TABLE analytics.review_threads (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  repository_id bigint NOT NULL REFERENCES analytics.repositories(id),
  pull_request_id bigint NOT NULL REFERENCES analytics.pull_requests(id),
  external_id text NOT NULL UNIQUE,
  path text,
  line integer,
  updated_at timestamptz NOT NULL
);

CREATE TABLE analytics.review_thread_comments (
  thread_id bigint NOT NULL REFERENCES analytics.review_threads(id),
  finding_candidate_id bigint NOT NULL REFERENCES analytics.finding_candidates(id),
  PRIMARY KEY (thread_id, finding_candidate_id)
);

CREATE TABLE analytics.review_thread_observations (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  thread_id bigint NOT NULL REFERENCES analytics.review_threads(id),
  observation_hash text NOT NULL,
  observed_at timestamptz NOT NULL,
  resolved boolean NOT NULL,
  outdated boolean NOT NULL,
  UNIQUE (thread_id, observation_hash)
);

CREATE TABLE analytics.provider_usage_observations (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  provider text NOT NULL,
  source_id text NOT NULL,
  observation_key text NOT NULL,
  observed_at timestamptz NOT NULL,
  last_observed_at timestamptz NOT NULL,
  external_updated_at timestamptz,
  scope text NOT NULL,
  window_id text,
  unit text,
  period_started_at timestamptz,
  period_ends_at timestamptz,
  reset_at timestamptz,
  usage numeric,
  limit_value numeric,
  usage_ratio numeric CHECK (usage_ratio IS NULL OR (usage_ratio >= 0 AND usage_ratio <= 1)),
  remaining numeric,
  status text NOT NULL CHECK (status IN ('success', 'empty', 'unsupported', 'schema_error', 'failed', 'blocked')),
  snapshot_hash text NOT NULL,
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  UNIQUE (provider, source_id, observation_key, snapshot_hash)
);
CREATE INDEX provider_usage_latest_idx
  ON analytics.provider_usage_observations (provider, scope, observation_key, observed_at DESC);

CREATE TABLE analytics.provider_collection_status (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  provider text NOT NULL,
  source_id text NOT NULL,
  run_id uuid REFERENCES analytics.collection_runs(id),
  observed_at timestamptz NOT NULL,
  status text NOT NULL CHECK (status IN ('success', 'partial', 'empty', 'unsupported', 'schema_error', 'failed', 'blocked')),
  coverage jsonb NOT NULL DEFAULT '{}'::jsonb,
  error_code text,
  error_summary text,
  UNIQUE (provider, source_id, observed_at)
);

CREATE TABLE analytics.tasks (
  id text PRIMARY KEY,
  external_source text,
  external_id text,
  title text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE analytics.agent_sessions (
  id text PRIMARY KEY,
  external_source text,
  external_id text,
  started_at timestamptz,
  ended_at timestamptz
);

CREATE TABLE analytics.llm_requests (
  id text PRIMARY KEY,
  task_id text REFERENCES analytics.tasks(id),
  session_id text REFERENCES analytics.agent_sessions(id),
  trace_id text,
  provider text,
  model text,
  observed_at timestamptz NOT NULL,
  input_tokens bigint,
  output_tokens bigint
);

CREATE TABLE analytics.task_pull_requests (
  task_id text NOT NULL REFERENCES analytics.tasks(id),
  pull_request_id bigint NOT NULL REFERENCES analytics.pull_requests(id),
  relation_source text NOT NULL,
  PRIMARY KEY (task_id, pull_request_id, relation_source)
);

CREATE TABLE analytics.task_agent_sessions (
  task_id text NOT NULL REFERENCES analytics.tasks(id),
  session_id text NOT NULL REFERENCES analytics.agent_sessions(id),
  relation_source text NOT NULL,
  PRIMARY KEY (task_id, session_id, relation_source)
);
