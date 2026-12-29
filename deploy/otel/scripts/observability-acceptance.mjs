export function canariesAbsent(value, { promptCanary, completionCanary } = {}) {
  const serialized = JSON.stringify(value);
  return (
    (!promptCanary || !serialized.includes(promptCanary)) &&
    (!completionCanary || !serialized.includes(completionCanary))
  );
}

export function matchesSyntheticTrace(
  record,
  { traceId, model, promptCanary, completionCanary },
) {
  return (
    record?.trace_id === traceId &&
    record?.gen_ai_response_model === model &&
    canariesAbsent(record, { promptCanary, completionCanary })
  );
}

export function matchesSyntheticLokiTrace(
  response,
  { traceId, promptCanary, completionCanary },
) {
  return response?.data?.result?.some((stream) =>
    stream.values?.some(([, raw]) => {
      try {
        const record = JSON.parse(raw);
        return (
          record.trace_id === traceId &&
          record.payload_dropped === true &&
          canariesAbsent(record, { promptCanary, completionCanary })
        );
      } catch {
        return false;
      }
    }),
  ) ?? false;
}

export function matchesRecentSyntheticMetric(
  response,
  { model, now = Date.now(), promptCanary, completionCanary },
) {
  const earliest = now / 1000 - 600;
  return response?.data?.result?.some((sample) => {
    const metric = sample?.metric;
    const timestamp = Number(sample?.value?.[0]);
    return (
      metric?.__name__ === "ai_gateway_requests_total" &&
      metric.model === model &&
      metric.provider === "graft-acceptance-provider" &&
      metric.gateway === "graft-acceptance" &&
      metric.env === "synthetic-acceptance" &&
      metric.status_code === "200" &&
      timestamp >= earliest &&
      Number(sample?.value?.[1]) > 0 &&
      canariesAbsent(sample, { promptCanary, completionCanary })
    );
  }) ?? false;
}
