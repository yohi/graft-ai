SELECT
  repository.owner,
  repository.name AS repository,
  pull_request.number AS pull_request_number,
  pull_request.review_status,
  count(candidate.id) AS finding_candidate_count,
  count(candidate.id) FILTER (WHERE status.resolved IS TRUE) AS resolved_thread_count,
  count(candidate.id) FILTER (WHERE status.resolved IS FALSE) AS unresolved_thread_count,
  count(candidate.id) FILTER (WHERE status.outdated IS TRUE) AS outdated_thread_count,
  count(candidate.id) FILTER (
    WHERE status.resolved IS NULL AND status.outdated IS NULL
  ) AS thread_status_unknown_count,
  max(status.last_observed_at) AS last_status_observed_at,
  'https://github.com/' || repository.owner || '/' || repository.name
    || '/pull/' || pull_request.number AS pull_request_url
FROM analytics.pull_requests AS pull_request
JOIN analytics.repositories AS repository
  ON repository.id = pull_request.repository_id
LEFT JOIN analytics.finding_candidates AS candidate
  ON candidate.pull_request_id = pull_request.id
LEFT JOIN analytics.latest_finding_status AS status
  ON status.finding_candidate_id = candidate.id
WHERE TRUE
  [[AND {{repository_filter}}]]
  [[AND {{pull_request_filter}}]]
GROUP BY
  repository.owner,
  repository.name,
  pull_request.number,
  pull_request.review_status
ORDER BY repository.owner, repository.name, pull_request.number;
