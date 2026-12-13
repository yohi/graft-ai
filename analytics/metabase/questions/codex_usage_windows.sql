SELECT
  CASE
    WHEN usage.details ->> 'durationMinutes' = '300' THEN '5-hour window'
    WHEN usage.details ->> 'durationMinutes' = '10080' THEN 'weekly window'
    ELSE coalesce(usage.window_id, usage.observation_key)
  END AS usage_window,
  usage.window_id AS source_window_id,
  CASE
    WHEN usage.details ->> 'durationMinutes' ~ '^[0-9]+$'
      THEN (usage.details ->> 'durationMinutes')::integer
  END AS duration_minutes,
  (usage.usage_ratio * 100)::numeric(6, 2) AS used_percent,
  usage.period_started_at,
  usage.period_ends_at,
  usage.reset_at,
  usage.status AS usage_observation_status,
  collection.status AS latest_collection_status,
  collection.coverage AS collection_coverage,
  usage.observed_at,
  usage.last_observed_at,
  collection.observed_at AS collection_observed_at,
  usage.details ->> 'surface' AS source_surface,
  usage.details ->> 'chatgptWebUsage' AS chatgpt_web_usage
FROM analytics.latest_provider_usage AS usage
LEFT JOIN analytics.latest_provider_collection_status AS collection
  ON collection.provider = usage.provider
  AND collection.source_id = usage.source_id
WHERE usage.provider = 'codex'
  AND usage.source_id = 'codex_app_server'
ORDER BY
  CASE usage.details ->> 'durationMinutes'
    WHEN '300' THEN 1
    WHEN '10080' THEN 2
    ELSE 3
  END,
  usage.window_id;
