import { body, traceIdHex } from "./synthetic-otlp-payload.mjs";

const smokeUrl = process.env.OTEL_SMOKE_URL;
const token = process.env.OTEL_SMOKE_TOKEN;
const openobserveUrl = process.env.OTEL_OPENOBSERVE_URL;
const openobserveAuthEnv = process.env.OTEL_OPENOBSERVE_AUTHORIZATION;
const rootEmail = process.env.OTEL_OPENOBSERVE_ROOT_EMAIL;
const rootPassword = process.env.OTEL_OPENOBSERVE_ROOT_PASSWORD;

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

async function fetchWithRetry(url, init, description, validate, attempts = 20, delayMs = 500) {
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
    } catch {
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

function searchBody(type, sql) {
  const end = nowMicros();
  const start = end - 600_000_000n; // 10 minutes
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
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    },
    "OTel receiver",
    (json) => json?.reason === "accepted",
  );
  console.log("OTel trace accepted by Alloy");

  await waitForOpenObserveFlush(Number(process.env.OTEL_OPENOBSERVE_FLUSH_WAIT_SECONDS || "75"));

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
          `SELECT * FROM default WHERE trace_id = '${traceIdHex}' AND gen_ai_response_model = 'smoke-response-model'`,
        ),
      ),
    },
    "OpenObserve traces",
    (json) =>
      json?.hits?.some(
        (hit) =>
          hit.trace_id === traceIdHex &&
          hit.gen_ai_response_model === "smoke-response-model" &&
          !JSON.stringify(hit).includes("sk-live-smoke"),
      ),
    40,
    2_000,
  );
  const trace = traces.hits.find(
    (hit) =>
      hit.trace_id === traceIdHex &&
      hit.gen_ai_response_model === "smoke-response-model" &&
      !JSON.stringify(hit).includes("sk-live-smoke"),
  );
  if (!trace) {
    throw new Error("Expected trace not found in OpenObserve");
  }
  console.log("OpenObserve trace found:", trace.trace_id, trace.span_id);

  // Logs (read with root credentials)
  const logs = await fetchWithRetry(
    `${openobserveUrl}/api/default/_search?type=logs`,
    {
      method: "POST",
      headers: {
        Authorization: rootAuth,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(searchBody("logs", "SELECT * FROM graft_ai_llm_logs")),
    },
    "OpenObserve logs",
    (json) =>
      json?.hits?.some((hit) => {
        const message = hit.message || "";
        return (
          message.includes(traceIdHex) &&
          message.includes('"payload_dropped":true') &&
          !message.includes("sk-live-smoke")
        );
      }),
    40,
    2_000,
  );
  const logRecord = logs.hits.find((hit) => {
    const message = hit.message || "";
    return (
      message.includes(traceIdHex) &&
      message.includes('"payload_dropped":true') &&
      !message.includes("sk-live-smoke")
    );
  });
  if (!logRecord) {
    throw new Error("Expected redacted log not found in OpenObserve");
  }
  console.log("OpenObserve redacted log found");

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
      json?.hits?.some(
        (hit) =>
          hit.__name__ === "ai_gateway_requests_total" &&
          hit.model === "smoke-model" &&
          hit.status_code === "200" &&
          Number(hit.value) > 0,
      ),
    40,
    2_000,
  );
  console.log("OpenObserve metric found");

  console.log("OpenObserve smoke test passed");
}

runSmokeTest().catch((error) => {
  console.error("OpenObserve smoke test failed:", error);
  process.exit(1);
});
