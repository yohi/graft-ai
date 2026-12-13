SELECT
  (SELECT count(*) FROM analytics.repositories) AS repository_count,
  (SELECT count(*) FROM analytics.pull_requests) AS pull_request_count,
  (
    SELECT count(*)
    FROM analytics.pull_requests
    WHERE review_status IN ('observed', 'findings', 'no_findings')
  ) AS pull_requests_with_review_observations,
  (SELECT count(*) FROM analytics.pull_requests WHERE review_status = 'findings')
    AS pull_requests_with_findings,
  (SELECT count(*) FROM analytics.pull_requests WHERE review_status = 'skip')
    AS review_skipped_pull_requests,
  (SELECT count(*) FROM analytics.pull_requests WHERE review_status = 'not_reviewed')
    AS not_reviewed_pull_requests,
  (SELECT count(*) FROM analytics.pull_requests WHERE review_status = 'no_findings')
    AS reviewed_without_findings_pull_requests,
  (SELECT count(*) FROM analytics.pull_requests WHERE review_status IN ('partial', 'unknown'))
    AS partial_or_unknown_review_pull_requests,
  (SELECT count(*) FROM analytics.finding_candidates) AS finding_candidate_count,
  GREATEST(
    (SELECT max(observed_at) FROM analytics.pull_requests),
    (SELECT max(last_observed_at) FROM analytics.finding_observations),
    (SELECT max(observed_at) FROM analytics.review_thread_observations),
    (SELECT max(last_observed_at) FROM analytics.provider_usage_observations),
    (
      SELECT max(finished_at)
      FROM analytics.collection_runs
      WHERE status <> 'running'
    )
  ) AS last_observed_at;
