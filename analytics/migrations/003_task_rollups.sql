ALTER TABLE analytics.finding_observations
  ADD COLUMN last_observed_at timestamptz;
UPDATE analytics.finding_observations SET last_observed_at = observed_at WHERE last_observed_at IS NULL;
ALTER TABLE analytics.finding_observations
  ALTER COLUMN last_observed_at SET NOT NULL;

ALTER TABLE analytics.review_thread_observations
  ADD COLUMN last_observed_at timestamptz;
UPDATE analytics.review_thread_observations SET last_observed_at = observed_at WHERE last_observed_at IS NULL;
ALTER TABLE analytics.review_thread_observations
  ALTER COLUMN last_observed_at SET NOT NULL;

ALTER TABLE analytics.llm_requests
  ADD COLUMN is_rework boolean NOT NULL DEFAULT false;

CREATE VIEW analytics.task_analytics_summary AS
WITH request_totals AS (
  SELECT task_id, count(*) AS request_count,
    sum(COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0)) AS total_tokens,
    sum(COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0)) FILTER (WHERE is_rework) AS rework_tokens
  FROM analytics.llm_requests
  WHERE task_id IS NOT NULL
  GROUP BY task_id
),
finding_totals AS (
  SELECT tpr.task_id, count(DISTINCT fc.id) AS finding_candidate_count
  FROM analytics.task_pull_requests tpr
  JOIN analytics.finding_candidates fc ON fc.pull_request_id = tpr.pull_request_id
  GROUP BY tpr.task_id
),
review_coverage AS (
  SELECT tpr.task_id, bool_or(pr.review_status NOT IN ('not_reviewed', 'unknown')) AS review_observed
  FROM analytics.task_pull_requests tpr
  JOIN analytics.pull_requests pr ON pr.id = tpr.pull_request_id
  GROUP BY tpr.task_id
)
SELECT t.id AS task_id,
  COALESCE(rt.request_count, 0) AS request_count,
  COALESCE(rt.total_tokens, 0) AS total_tokens,
  rt.rework_tokens,
  COALESCE(ft.finding_candidate_count, 0) AS finding_candidate_count,
  COALESCE(rc.review_observed, false) AS review_observed
FROM analytics.tasks t
LEFT JOIN request_totals rt ON rt.task_id = t.id
LEFT JOIN finding_totals ft ON ft.task_id = t.id
LEFT JOIN review_coverage rc ON rc.task_id = t.id;
