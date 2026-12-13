SELECT
  repository.owner,
  repository.name AS repository,
  pull_request.number AS pull_request_number,
  coalesce(candidate.severity, 'unknown') AS severity,
  coalesce(candidate.category, 'unclassified') AS category,
  coalesce(candidate.effort, 'unknown') AS effort,
  coalesce(candidate.classification_source, 'unknown') AS classification_source,
  coalesce(status.resolved::text, 'unknown') AS resolved_status,
  coalesce(status.outdated::text, 'unknown') AS outdated_status,
  count(*) AS finding_candidate_count,
  max(status.last_observed_at) AS last_status_observed_at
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
  [[AND {{severity_filter}}]]
  [[AND {{category_filter}}]]
  [[AND {{effort_filter}}]]
GROUP BY
  repository.owner,
  repository.name,
  pull_request.number,
  candidate.severity,
  candidate.category,
  candidate.effort,
  candidate.classification_source,
  status.resolved,
  status.outdated
ORDER BY
  repository.owner,
  repository.name,
  pull_request.number,
  severity,
  category,
  effort,
  resolved_status,
  outdated_status;
