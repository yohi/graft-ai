SELECT
  repository.owner,
  repository.name AS repository,
  count(candidate.id) AS finding_candidate_count,
  count(candidate.id) FILTER (WHERE status.resolved IS TRUE) AS resolved_thread_count,
  count(candidate.id) FILTER (WHERE status.resolved IS FALSE) AS unresolved_thread_count,
  count(candidate.id) FILTER (WHERE status.outdated IS TRUE) AS outdated_thread_count,
  count(candidate.id) FILTER (
    WHERE status.resolved IS NULL AND status.outdated IS NULL
  ) AS thread_status_unknown_count
FROM analytics.finding_candidates AS candidate
JOIN analytics.repositories AS repository
  ON repository.id = candidate.repository_id
LEFT JOIN analytics.latest_finding_status AS status
  ON status.finding_candidate_id = candidate.id
WHERE TRUE
  [[AND {{repository_filter}}]]
GROUP BY repository.owner, repository.name
ORDER BY finding_candidate_count DESC, repository.owner, repository.name;
