export function canariesAbsent(value, { promptCanary, completionCanary } = {}) {
  const serialized = JSON.stringify(value) ?? "";
  return (
    (!promptCanary || !serialized.includes(promptCanary)) &&
    (!completionCanary || !serialized.includes(completionCanary))
  );
}

export class SyntheticCanaryLeakError extends Error {
  constructor() {
    super("Synthetic canary detected in search response");
  }
}

export function acceptsSyntheticSearchResponse(
  response,
  { promptCanary, completionCanary, positiveMatch },
) {
  if (!canariesAbsent(response, { promptCanary, completionCanary })) {
    throw new SyntheticCanaryLeakError();
  }
  return positiveMatch(response);
}

export function matchesSyntheticTrace(record, { traceId, model }) {
  return (
    record?.trace_id === traceId && record?.gen_ai_response_model === model
  );
}

export function matchesSyntheticLokiTrace(response, { traceId }) {
  return (
    response?.data?.result?.some((stream) =>
      stream.values?.some(([, raw]) => {
        try {
          const record = JSON.parse(raw);
          return record.trace_id === traceId && record.payload_dropped === true;
        } catch {
          return false;
        }
      }),
    ) ?? false
  );
}

export function matchesRecentSyntheticMetric(
  response,
  {
    model,
    provider = "graft-acceptance-provider",
    gateway = "graft-acceptance",
    env = "synthetic-acceptance",
    now = Date.now(),
  },
) {
  const earliest = now / 1000 - 600;
  return (
    response?.data?.result?.some((sample) => {
      const metric = sample?.metric;
      const timestamp = Number(sample?.value?.[0]);
      return (
        metric?.__name__ === "ai_gateway_requests_total" &&
        metric.model === model &&
        metric.provider === provider &&
        metric.gateway === gateway &&
        metric.env === env &&
        metric.status_code === "200" &&
        timestamp >= earliest &&
        Number(sample?.value?.[1]) > 0
      );
    }) ?? false
  );
}
