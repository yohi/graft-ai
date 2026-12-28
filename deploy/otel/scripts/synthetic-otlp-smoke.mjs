import { body, traceId, traceIdHex } from "./synthetic-otlp-payload.mjs";

const smokeUrl = process.env.OTEL_SMOKE_URL;
const token = process.env.OTEL_SMOKE_TOKEN;
const prometheusUrl = process.env.OTEL_SMOKE_PROMETHEUS_URL;
const lokiUrl = process.env.OTEL_SMOKE_LOKI_URL;
const tempoUrl = process.env.OTEL_SMOKE_TEMPO_URL;

if (!smokeUrl || !token || !prometheusUrl || !lokiUrl || !tempoUrl) {
  throw new Error("OTel smoke environment is incomplete");
}

const smokeMetricLabels = {
  model: "smoke-model",
  provider: "smoke-provider",
  status_code: "200",
  env: "smoke",
  gateway: "smoke",
};
const expectedLokiLabels = {
  env: "smoke",
  gateway: "smoke",
  model: "smoke-model",
  status_code: "200",
};
const prometheusQuery = `ai_gateway_requests_total{${Object.entries(
  smokeMetricLabels,
)
  .map(([key, value]) => `${key}="${value}"`)
  .join(",")}}`;
const tempoResponseHasTrace = (json) =>
  [...(json?.batches ?? []), ...(json?.resourceSpans ?? [])].some((batch) =>
    batch?.scopeSpans?.some((scope) =>
      scope?.spans?.some(
        (span) => span?.traceId === traceId || span?.traceId === traceIdHex,
      ),
    ),
  );
function lokiRecordMatches(stream) {
  const labels = stream?.stream;
  if (
    labels === null ||
    typeof labels !== "object" ||
    Array.isArray(labels) ||
    JSON.stringify(Object.keys(labels).sort()) !==
      JSON.stringify(Object.keys(expectedLokiLabels).sort()) ||
    !Object.entries(expectedLokiLabels).every(
      ([key, value]) => labels[key] === value,
    )
  ) {
    return false;
  }

  if (!Array.isArray(stream.values)) return false;

  return stream.values.some(([, rawRecord]) => {
    try {
      const record = JSON.parse(rawRecord);
      const serialized = JSON.stringify(record);
      return (
        record.provider === "smoke-provider" &&
        record.input_tokens === 12 &&
        record.output_tokens === 7 &&
        record.total_tokens === 19 &&
        Math.abs(record.cost_usd - 0.0125) < 1e-9 &&
        serialized.includes("[REDACTED]") &&
        !serialized.includes("sk-live-smoke")
      );
    } catch {
      return false;
    }
  });
}
async function fetchWithRetry(url, init, description, validate) {
  const attempts = Number(process.env.OTEL_SMOKE_RETRY_ATTEMPTS || "20");
  const delayMs = Number(process.env.OTEL_SMOKE_RETRY_DELAY_MS || "500");
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const response = await fetch(url, {
        ...init,
        signal: AbortSignal.timeout(3_000),
      });
      if (!response.ok) {
        lastError = new Error(
          `${description} returned HTTP ${response.status}`,
        );
      } else if (validate) {
        const body = await response.json();
        if (validate(body)) {
          return response;
        }
        lastError = new Error(
          `${description} response did not match expected data`,
        );
      } else {
        return response;
      }
    } catch (error) {
      lastError = error;
    }
    if (attempt < attempts - 1) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  throw new Error(`${description} did not become ready: ${lastError}`);
}

await fetchWithRetry(
  smokeUrl,
  {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  },
  "OTel receiver",
  (json) => json?.reason === "accepted",
);

await fetchWithRetry(
  `${prometheusUrl}/api/v1/query?query=${encodeURIComponent(prometheusQuery)}`,
  {},
  "Prometheus query",
  (json) =>
    json?.data?.result?.some((sample) => {
      const metric = sample?.metric;
      return (
        metric?.__name__ === "ai_gateway_requests_total" &&
        Object.entries(smokeMetricLabels).every(
          ([key, value]) => metric?.[key] === value,
        ) &&
        Number(sample?.value?.[1]) > 0
      );
    }),
);
await fetchWithRetry(
  `${lokiUrl}/loki/api/v1/query_range?query=${encodeURIComponent('{gateway="smoke",env="smoke",model="smoke-model",status_code="200"}')}`,
  {},
  "Loki query",
  (json) => json?.data?.result?.some(lokiRecordMatches),
);
await fetchWithRetry(
  `${tempoUrl}/api/traces/${traceIdHex}`,
  {},
  "Tempo query",
  tempoResponseHasTrace,
);
