WITH usage AS (
  SELECT *
  FROM analytics.latest_provider_usage
  WHERE provider = 'coderabbit'
),
metrics AS (
  SELECT
    'Billing-period reviews (not rolling quota)'::text AS metric,
    usage.usage AS value,
    'reviews'::text AS unit,
    usage.status AS observation_status,
    usage.reset_at,
    usage.observed_at,
    usage.last_observed_at,
    usage.source_id,
    usage.observation_key,
    usage.details
  FROM usage
  WHERE source_id = 'coderabbit-usage'
    AND observation_key = 'billing_period'
  UNION ALL
  SELECT
    'Additional spend',
    CASE
      WHEN details ->> 'spendCents' ~ '^[0-9]+$'
        THEN (details ->> 'spendCents')::numeric / 100
    END,
    'USD',
    status,
    reset_at,
    observed_at,
    last_observed_at,
    source_id,
    observation_key,
    details
  FROM usage
  WHERE source_id = 'coderabbit-usage'
    AND observation_key = 'billing_period'
  UNION ALL
  SELECT
    'Waived amount',
    CASE
      WHEN details ->> 'waivedCents' ~ '^[0-9]+$'
        THEN (details ->> 'waivedCents')::numeric / 100
    END,
    'USD',
    status,
    reset_at,
    observed_at,
    last_observed_at,
    source_id,
    observation_key,
    details
  FROM usage
  WHERE source_id = 'coderabbit-usage'
    AND observation_key = 'billing_period'
  UNION ALL
  SELECT
    'Prepaid credits remaining',
    remaining / 100,
    'USD',
    status,
    reset_at,
    observed_at,
    last_observed_at,
    source_id,
    observation_key,
    details
  FROM usage
  WHERE source_id = 'coderabbit-credits'
    AND observation_key = 'prepaid_credits'
  UNION ALL
  SELECT
    'Included reviews / rolling allowance',
    NULL::numeric,
    'unknown',
    status,
    reset_at,
    observed_at,
    last_observed_at,
    source_id,
    observation_key,
    details
  FROM usage
  WHERE source_id = 'coderabbit-usage'
    AND observation_key = 'included_reviews'
  UNION ALL
  SELECT
    'Legacy CLI credits',
    NULL::numeric,
    'unknown',
    status,
    reset_at,
    observed_at,
    last_observed_at,
    source_id,
    observation_key,
    details
  FROM usage
  WHERE source_id = 'coderabbit-credits'
    AND observation_key = 'legacy_cli_credits'
  UNION ALL
  SELECT
    'Prepaid credits remaining',
    NULL::numeric,
    'USD',
    NULL::text,
    NULL::timestamptz,
    NULL::timestamptz,
    NULL::timestamptz,
    'coderabbit-credits'::text,
    'prepaid_credits'::text,
    NULL::jsonb
  WHERE NOT EXISTS (
    SELECT 1
    FROM usage
    WHERE source_id = 'coderabbit-credits'
      AND observation_key = 'prepaid_credits'
  )
  UNION ALL
  SELECT
    'Legacy CLI credits',
    NULL::numeric,
    'unknown',
    NULL::text,
    NULL::timestamptz,
    NULL::timestamptz,
    NULL::timestamptz,
    'coderabbit-credits'::text,
    'legacy_cli_credits'::text,
    NULL::jsonb
  WHERE NOT EXISTS (
    SELECT 1
    FROM usage
    WHERE source_id = 'coderabbit-credits'
      AND observation_key = 'legacy_cli_credits'
  )
)
SELECT
  metrics.metric,
  metrics.value,
  metrics.unit,
  metrics.observation_status,
  collection.status AS latest_collection_status,
  collection.coverage AS collection_coverage,
  metrics.reset_at,
  metrics.observed_at,
  metrics.last_observed_at,
  collection.observed_at AS collection_observed_at,
  metrics.source_id,
  metrics.observation_key,
  metrics.details ->> 'enrolled' AS credit_enrollment,
  metrics.details ->> 'usageBillingActive' AS usage_billing_active,
  metrics.details ->> 'usageBillingConfigured' AS usage_billing_configured
FROM metrics
LEFT JOIN analytics.latest_provider_collection_status AS collection
  ON collection.provider = 'coderabbit'
  AND collection.source_id = metrics.source_id
ORDER BY metrics.source_id, metrics.observation_key, metrics.metric;
