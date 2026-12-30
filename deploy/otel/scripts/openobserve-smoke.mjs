import { readFileSync } from "node:fs";
import {
  body,
  traceIdHex as fixtureTraceIdHex,
} from "./synthetic-otlp-payload.mjs";
import {
  acceptsSyntheticSearchResponse,
  SyntheticCanaryLeakError,
  matchesRecentSyntheticMetric,
  matchesSyntheticLokiTrace,
  matchesSyntheticTrace,
} from "./observability-acceptance.mjs";

const smokeUrl = process.env.OTEL_SMOKE_URL;
const token = process.env.OTEL_SMOKE_TOKEN;
const openobserveUrl = process.env.OTEL_OPENOBSERVE_URL;
const openobserveAuthEnv = process.env.OTEL_OPENOBSERVE_AUTHORIZATION;
const rootEmail = process.env.OTEL_OPENOBSERVE_ROOT_EMAIL;
const rootPassword = process.env.OTEL_OPENOBSERVE_ROOT_PASSWORD;
const protobufFile = process.env.OTEL_SMOKE_PROTOBUF_FILE;
const traceStartTimeUnixNano =
  process.env.OTEL_SMOKE_TRACE_START_TIME_UNIX_NANO;
const traceIdHex = process.env.OTEL_SMOKE_TRACE_ID || fixtureTraceIdHex;
const model =
  process.env.OTEL_SMOKE_MODEL ||
  (process.env.OTEL_SMOKE_TRACE_ID
    ? `graft-acceptance-model-${traceIdHex.slice(0, 8)}`
    : "smoke-response-model");
const usesAcceptanceTrace = Boolean(process.env.OTEL_SMOKE_TRACE_ID);
const metricModel = usesAcceptanceTrace ? model : "smoke-model";
const backendLabels = {
  gateway: usesAcceptanceTrace ? "graft-acceptance" : "smoke",
  env: usesAcceptanceTrace ? "synthetic-acceptance" : "smoke",
  model: metricModel,
  provider: usesAcceptanceTrace
    ? "graft-acceptance-provider"
    : "smoke-provider",
};
const provider = backendLabels.provider;
const promptCanary = process.env.OTEL_SMOKE_TRACE_ID
  ? `GRAFT_PROMPT_CANARY_${traceIdHex}`
  : "sk-live-smoke";
const spanIdHex = process.env.OTEL_SMOKE_SPAN_ID;
const completionCanary = spanIdHex
  ? `GRAFT_COMPLETION_CANARY_${spanIdHex}`
  : "";
const backendUrls = {
  prometheus: process.env.OTEL_SMOKE_PROMETHEUS_URL,
  loki: process.env.OTEL_SMOKE_LOKI_URL,
  tempo: process.env.OTEL_SMOKE_TEMPO_URL,
};

if (!smokeUrl || !token || !openobserveUrl) {
  throw new Error(
    "OTEL_SMOKE_URL, OTEL_SMOKE_TOKEN, OTEL_OPENOBSERVE_URL are required",
  );
}
if (!rootEmail || !rootPassword) {
  throw new Error(
    "OTEL_OPENOBSERVE_ROOT_EMAIL and OTEL_OPENOBSERVE_ROOT_PASSWORD are required",
  );
}

function nowMicros() {
  return BigInt(Date.now()) * 1000n;
}

function basicAuthHeader(email, password) {
  const creds = Buffer.from(`${email}:${password}`, "utf-8").toString("base64");
  return `Basic ${creds}`;
}

async function fetchWithRetry(
  url,
  init,
  description,
  validate,
  attempts = 20,
  delayMs = 500,
) {
  let lastFailure = "request_failed";
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const response = await fetch(url, {
        ...init,
        redirect: "error",
        signal: AbortSignal.timeout(5_000),
      });
      const text = await response.text();
      if (!response.ok) {
        lastFailure = `http_${response.status}`;
      } else {
        let responseBody;
        try {
          responseBody = text ? JSON.parse(text) : {};
        } catch {
          responseBody = text;
        }
        if (validate) {
          if (validate(responseBody)) {
            return responseBody;
          }
          lastFailure = "unexpected_response";
        } else {
          return responseBody;
        }
      }
    } catch (error) {
      if (error instanceof SyntheticCanaryLeakError) throw error;
      // Fetch errors can include the full URL, which may carry credentials.
      lastFailure = "request_failed";
    }
    if (attempt < attempts - 1) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  throw new Error(`${description} did not become ready (${lastFailure})`);
}

async function waitForOpenObserveReady() {
  console.log("Waiting for OpenObserve API to become ready...");
  await fetchWithRetry(
    `${openobserveUrl}/healthz`,
    {},
    "OpenObserve health",
    (json) => json?.status === "ok" || json?.status === "pass",
    60,
    1_000,
  );
}

async function waitForOpenObserveFlush(seconds = 75) {
  console.log(`Waiting ${seconds}s for OpenObserve WAL flush...`);
  await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
}

function requireTrace(json) {
  return json?.hits?.find((hit) =>
    matchesSyntheticTrace(hit, {
      traceId: traceIdHex,
      model,
      promptCanary,
      completionCanary,
    }),
  );
}

function requireCanarySafeSearchResponse(response, positiveMatch) {
  return acceptsSyntheticSearchResponse(response, {
    promptCanary,
    completionCanary,
    positiveMatch,
  });
}

function searchBody(type, sql) {
  const end = nowMicros();
  const start = traceStartTimeUnixNano
    ? BigInt(traceStartTimeUnixNano) / 1000n - 60_000_000n
    : end - 600_000_000n; // 10 minutes
  return {
    query: {
      sql,
      start_time: Number(start),
      end_time: Number(end),
    },
  };
}

const rootAuth = basicAuthHeader(rootEmail, rootPassword);

async function runSmokeTest() {
  const payload = protobufFile
    ? readFileSync(protobufFile)
    : Buffer.from(JSON.stringify(body));
  await waitForOpenObserveReady();

  // OpenObserve OSS v1.3.0 local-mode user/org caches and watchers initialize
  // asynchronously after the HTTP server starts. Wait for the post-startup caches
  // to settle before sending data.
  const startupSettleSeconds = Number(
    process.env.OTEL_OPENOBSERVE_STARTUP_SETTLE_SECONDS || "60",
  );
  if (startupSettleSeconds > 0) {
    console.log(
      `Waiting ${startupSettleSeconds}s for OpenObserve caches to settle...`,
    );
    await new Promise((resolve) =>
      setTimeout(resolve, startupSettleSeconds * 1000),
    );
  }

  const ingestAuth = openobserveAuthEnv;
  if (!ingestAuth) {
    throw new Error("OTEL_OPENOBSERVE_AUTHORIZATION is required");
  }
  console.log("Using provided OpenObserve ingestion authorization");

  await fetchWithRetry(
    smokeUrl,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": protobufFile
          ? "application/x-protobuf"
          : "application/json",
      },
      body: payload,
    },
    "OTel receiver",
    (json) => json?.reason === "accepted",
  );
  console.log("OTel trace accepted by Alloy");

  await waitForOpenObserveFlush(
    Number(process.env.OTEL_OPENOBSERVE_FLUSH_WAIT_SECONDS || "75"),
  );

  // Traces (read with root credentials)
  const traces = await fetchWithRetry(
    `${openobserveUrl}/api/default/_search?type=traces`,
    {
      method: "POST",
      headers: {
        Authorization: rootAuth,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(
        searchBody(
          "traces",
          `SELECT * FROM default WHERE trace_id = '${traceIdHex}' AND gen_ai_response_model = '${model}'`,
        ),
      ),
    },
    "OpenObserve traces",
    (json) =>
      requireCanarySafeSearchResponse(json, (value) =>
        Boolean(requireTrace(value)),
      ),
    40,
    2_000,
  );
  const trace = requireTrace(traces);
  if (!trace) {
    throw new Error("Expected trace not found in OpenObserve");
  }
  console.log("OpenObserve trace found:", trace.trace_id, trace.span_id);
  console.log(
    "Backend openobserve-traces=PASS (matching trace; canaries absent from this search response)",
  );

  // Logs (read with root credentials)
  const logs = await fetchWithRetry(
    `${openobserveUrl}/api/default/_search?type=logs`,
    {
      method: "POST",
      headers: {
        Authorization: rootAuth,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(
        searchBody("logs", "SELECT * FROM graft_ai_llm_logs"),
      ),
    },
    "OpenObserve logs",
    (json) =>
      requireCanarySafeSearchResponse(json, (value) =>
        value?.hits?.some((hit) => {
          const message = hit.message || "";
          return (
            message.includes(traceIdHex) &&
            message.includes('"payload_dropped":true')
          );
        }),
      ),
    40,
    2_000,
  );
  const logRecord = logs.hits.find((hit) => {
    const message = hit.message || "";
    return (
      message.includes(traceIdHex) && message.includes('"payload_dropped":true')
    );
  });
  if (!logRecord) {
    throw new Error("Expected redacted log not found in OpenObserve");
  }
  console.log("OpenObserve redacted log found");
  console.log(
    "Backend openobserve-logs=PASS (matching redacted record; canaries absent from this search response)",
  );

  // Metrics (read with root credentials)
  await fetchWithRetry(
    `${openobserveUrl}/api/default/_search?type=metrics`,
    {
      method: "POST",
      headers: {
        Authorization: rootAuth,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(
        searchBody("metrics", "SELECT * FROM ai_gateway_requests_total"),
      ),
    },
    "OpenObserve metrics",
    (json) =>
      requireCanarySafeSearchResponse(json, (value) =>
        value?.hits?.some(
          (hit) =>
            hit.__name__ === "ai_gateway_requests_total" &&
            hit.model === metricModel &&
            hit.provider === provider &&
            hit.status_code === "200" &&
            Number(hit.value) > 0,
        ),
      ),
    40,
    2_000,
  );
  console.log("OpenObserve metric found");
  console.log(
    "Backend openobserve-metrics=PASS (recent matching synthetic metric)",
  );

  const results = [];
  let unverifiedBackend = false;
  for (const [backend, url] of Object.entries(backendUrls)) {
    if (!url) {
      results.push(`${backend}=SKIP (endpoint not configured)`);
      continue;
    }
    let queryUrl;
    let description;
    let validate;
    if (backend === "tempo") {
      queryUrl = `${url}/api/traces/${traceIdHex}`;
      description = "Tempo synthetic trace";
      const traceIdBase64 = Buffer.from(traceIdHex, "hex").toString("base64");
      validate = (json) =>
        requireCanarySafeSearchResponse(json, (value) => {
          const serialized = JSON.stringify(value);
          return (
            serialized.toLowerCase().includes(traceIdHex) ||
            serialized.includes(traceIdBase64)
          );
        });
    } else if (backend === "loki") {
      const selector = `{gateway="${backendLabels.gateway}",env="${backendLabels.env}",model="${backendLabels.model}",status_code="200"}`;
      queryUrl = `${url}/loki/api/v1/query_range?query=${encodeURIComponent(selector)}`;
      description = "Loki synthetic log";
      validate = (json) =>
        requireCanarySafeSearchResponse(json, (value) =>
          matchesSyntheticLokiTrace(value, { traceId: traceIdHex }),
        );
    } else {
      const selector = `ai_gateway_requests_total{gateway="${backendLabels.gateway}",env="${backendLabels.env}",model="${backendLabels.model}",provider="${backendLabels.provider}",status_code="200"}`;
      queryUrl = `${url}/api/v1/query?query=${encodeURIComponent(selector)}`;
      description = "Prometheus synthetic metric";
      validate = (json) =>
        requireCanarySafeSearchResponse(json, (value) =>
          matchesRecentSyntheticMetric(value, backendLabels),
        );
    }
    try {
      await fetchWithRetry(queryUrl, {}, description, validate, 40, 1_000);
      results.push(
        `${backend}=PASS (matching synthetic data; canaries absent from this search response)`,
      );
    } catch (error) {
      if (error instanceof SyntheticCanaryLeakError) {
        results.push(`${backend}=FAIL (canary leak detected)`);
        for (const result of results) console.log(`Backend ${result}`);
        error.secondaryBackend = backend;
        throw error;
      }
      const result = /http_4\d\d/.test(error.message) ? "FAIL" : "UNVERIFIED";
      results.push(`${backend}=${result} (matching data not confirmed)`);
      unverifiedBackend = true;
    }
  }
  for (const result of results) console.log(`Backend ${result}`);
  if (unverifiedBackend) {
    const error = new Error(
      "One or more configured backends could not verify the synthetic data",
    );
    error.secondaryBackend = true;
    throw error;
  }

  console.log("OpenObserve smoke test passed");
}

runSmokeTest().catch((error) => {
  const result =
    error instanceof SyntheticCanaryLeakError ||
    /http_4\d\d/.test(error.message)
      ? "FAIL"
      : "UNVERIFIED";
  if (!error.secondaryBackend) {
    console.error(
      `Backend openobserve=${result} (delivery or canary check incomplete)`,
    );
  }
  console.error("OpenObserve smoke test failed:", error);
  process.exit(1);
});
