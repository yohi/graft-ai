SELECT
  repository.owner,
  repository.name AS repository,
  pull_request.number AS pull_request_number,
  pull_request.review_status,
  candidate.external_id AS finding_reference,
  candidate.source_kind,
  candidate.classification_source,
  coalesce(candidate.severity, 'unknown') AS severity,
  coalesce(candidate.category, 'unclassified') AS category,
  coalesce(candidate.effort, 'unknown') AS effort,
  candidate.path,
  candidate.line,
  candidate.body_excerpt AS redacted_excerpt,
  status.resolved,
  status.outdated,
  status.observed_at,
  status.last_observed_at,
  'https://github.com/' || repository.owner || '/' || repository.name
    || '/pull/' || pull_request.number AS pull_request_url
FROM analytics.finding_candidates AS candidate
JOIN analytics.repositories AS repository
  ON repository.id = candidate.repository_id
JOIN analytics.pull_requests AS pull_request
  ON pull_request.id = candidate.pull_request_id
LEFT JOIN analytics.latest_finding_status AS status
  ON status.finding_candidate_id = candidate.id
WHERE TRUE
  [[AND {{repository_filter}}]]
  [[AND {{pull_request_filter}}]]
ORDER BY repository.owner, repository.name, pull_request.number, candidate.external_id;
