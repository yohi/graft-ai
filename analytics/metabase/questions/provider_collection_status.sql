WITH latest_github_run AS (
  SELECT
    collector AS provider,
    collector AS source_id,
    status AS latest_collection_status,
    coverage,
    error_code,
    error_summary,
    coalesce(finished_at, started_at) AS collection_observed_at
  FROM analytics.collection_runs
  WHERE collector = 'github-review'
  ORDER BY started_at DESC, id DESC
  LIMIT 1
),
provider_runs AS (
  SELECT
    provider,
    source_id,
    status AS latest_collection_status,
    coverage,
    error_code,
    error_summary,
    observed_at AS collection_observed_at
  FROM analytics.latest_provider_collection_status
)
SELECT *
FROM (
  SELECT * FROM latest_github_run
  UNION ALL
  SELECT * FROM provider_runs
) AS collection
ORDER BY provider, source_id;
