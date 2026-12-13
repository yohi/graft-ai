CREATE VIEW analytics.latest_provider_usage AS
SELECT DISTINCT ON (provider, source_id, observation_key)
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
ORDER BY provider, source_id, observation_key, observed_at DESC, id DESC;

CREATE VIEW analytics.review_candidate_counts AS
SELECT
  repository_id,
  pull_request_id,
  severity,
  category,
  effort,
  count(*) AS candidate_count
FROM analytics.finding_candidates
GROUP BY repository_id, pull_request_id, severity, category, effort;

CREATE VIEW analytics.pull_request_review_summary AS
SELECT
  repository_id,
  pull_request_id,
  count(*) AS finding_candidate_count,
  count(*) FILTER (WHERE severity = 'unknown') AS unclassified_candidate_count,
  count(*) FILTER (WHERE severity = 'critical') AS critical_candidate_count,
  count(*) FILTER (WHERE severity = 'high') AS high_candidate_count,
  count(*) FILTER (WHERE severity = 'medium') AS medium_candidate_count,
  count(*) FILTER (WHERE severity = 'low') AS low_candidate_count,
  count(*) FILTER (WHERE severity = 'info') AS info_candidate_count
FROM analytics.finding_candidates
GROUP BY repository_id, pull_request_id;
