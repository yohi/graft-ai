CREATE OR REPLACE VIEW analytics.latest_provider_usage AS
SELECT DISTINCT ON (provider, source_id, observation_key, scope, window_id)
  provider,
  source_id,
  observation_key,
  scope,
  window_id,
  unit,
  period_started_at,
  period_ends_at,
  reset_at,
  usage,
  limit_value,
  usage_ratio,
  remaining,
  status,
  observed_at,
  last_observed_at,
  external_updated_at,
  details
FROM analytics.provider_usage_observations
ORDER BY
  provider,
  source_id,
  observation_key,
  scope,
  window_id,
  last_observed_at DESC,
  observed_at DESC,
  id DESC;

CREATE VIEW analytics.latest_provider_collection_status AS
SELECT DISTINCT ON (provider, source_id)
  provider,
  source_id,
  run_id,
  observed_at,
  status,
  coverage,
  error_code,
  error_summary
FROM analytics.provider_collection_status
ORDER BY provider, source_id, observed_at DESC, id DESC;

CREATE VIEW analytics.latest_finding_status AS
WITH ranked_states AS (
  SELECT
    candidate.id AS finding_candidate_id,
    thread_observation.resolved,
    thread_observation.outdated,
    thread_observation.observed_at,
    thread_observation.last_observed_at,
    row_number() OVER (
      PARTITION BY candidate.id
      ORDER BY
        thread_observation.last_observed_at DESC NULLS LAST,
        thread_observation.observed_at DESC NULLS LAST,
        thread_observation.id DESC NULLS LAST,
        thread.id DESC NULLS LAST
    ) AS state_rank
  FROM analytics.finding_candidates AS candidate
  LEFT JOIN analytics.review_comments AS comment
    ON comment.source_kind = candidate.source_kind
    AND comment.external_id = candidate.external_id
  LEFT JOIN analytics.review_thread_comment_refs AS comment_ref
    ON comment_ref.review_comment_id = comment.id
  LEFT JOIN analytics.review_threads AS thread
    ON thread.id = comment_ref.thread_id
  LEFT JOIN analytics.review_thread_observations AS thread_observation
    ON thread_observation.thread_id = thread.id
)
SELECT
  finding_candidate_id,
  resolved,
  outdated,
  observed_at,
  last_observed_at
FROM ranked_states
WHERE state_rank = 1;
