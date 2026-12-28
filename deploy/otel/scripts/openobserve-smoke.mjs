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

const traceId = Buffer.from("00112233445566778899aabbccddeeff", "hex").toString(
  "base64",
);
const spanId = Buffer.from("0112233445566778", "hex").toString("base64");
const traceIdHex = "00112233445566778899aabbccddeeff";
const now = BigInt(Date.now()) * 1_000_000n;

const body = {
  resourceSpans: [
    {
      scopeSpans: [
        {
          spans: [
            {
              traceId,
              spanId,
              name: "synthetic-request",
              kind: "SPAN_KIND_SERVER",
              startTimeUnixNano: String(now),
              endTimeUnixNano: String(now + 25_000_000n),
              attributes: [
                {
                  key: "gen_ai.request.model",
                  value: { stringValue: "smoke-model" },
                },
                {
                  key: "gen_ai.model.provider",
                  value: { stringValue: "smoke-provider" },
                },
                { key: "gen_ai.usage.input_tokens", value: { intValue: "12" } },
                { key: "gen_ai.usage.output_tokens", value: { intValue: "7" } },
                { key: "gen_ai.usage.total_tokens", value: { intValue: "19" } },
                { key: "gen_ai.usage.cost", value: { doubleValue: 0.0125 } },
                {
                  key: "http.response.status_code",
                  value: { intValue: "200" },
                },
                {
                  key: "cf-aig-request-id",
                  value: { stringValue: "smoke-request" },
                },
                { key: "gateway", value: { stringValue: "smoke" } },
                { key: "env", value: { stringValue: "smoke" } },
                {
                  key: "gen_ai.prompt_json",
                  value: { stringValue: '{"token":"sk-live-smoke"}' },
                },
              ],
            },
          ],
        },
      ],
    },
  ],
};

function nowMicros() {
  return BigInt(Date.now()) * 1000n;
}

function basicAuthHeader(email, password) {
  const creds = Buffer.from(`${email}:${password}`, "utf-8").toString("base64");
  return `Basic ${creds}`;
}

async function fetchWithRetry(url, init, description, validate, attempts = 20, delayMs = 500) {
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const response = await fetch(url, {
        ...init,
        signal: AbortSignal.timeout(5_000),
      });
      const text = await response.text();
      if (!response.ok) {
        lastError = new Error(
          `${description} returned HTTP ${response.status}: ${text.slice(0, 200)}`,
        );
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
          lastError = new Error(
            `${description} response did not match expected data: ${JSON.stringify(responseBody).slice(0, 200)}`,
          );
        } else {
          return responseBody;
        }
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
        searchBody("traces", `SELECT * FROM default WHERE trace_id = '${traceIdHex}'`),
      ),
    },
    "OpenObserve traces",
    (json) => json?.hits?.some((hit) => hit.trace_id === traceIdHex),
    40,
    2_000,
  );
  const trace = traces.hits.find((hit) => hit.trace_id === traceIdHex);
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
          message.includes("[REDACTED]") &&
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
      message.includes("[REDACTED]") &&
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
