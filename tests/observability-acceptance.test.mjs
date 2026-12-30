import assert from "node:assert/strict";
import { test } from "node:test";
import {
  canariesAbsent,
  acceptsSyntheticSearchResponse,
  matchesRecentSyntheticMetric,
  matchesSyntheticLokiTrace,
  matchesSyntheticTrace,
} from "../deploy/otel/scripts/observability-acceptance.mjs";
import { verifyOpenObserveCompose } from "../deploy/otel/scripts/verify-openobserve-compose.mjs";

const acceptance = {
  traceId: "0123456789abcdef0123456789abcdef",
  model: "graft-acceptance-model-01234567",
  promptCanary: "GRAFT_PROMPT_CANARY_0123456789abcdef0123456789abcdef",
  completionCanary: "GRAFT_COMPLETION_CANARY_01234567",
};

test("trace matches only the requested synthetic trace with both canaries absent", () => {
  const trace = {
    trace_id: acceptance.traceId,
    gen_ai_response_model: acceptance.model,
    span_id: "0123456789abcdef",
    attributes: { payload_dropped: true },
  };
  assert.equal(matchesSyntheticTrace(trace, acceptance), true);
  const traceWithPrompt = { ...trace, body: acceptance.promptCanary };
  assert.equal(matchesSyntheticTrace(traceWithPrompt, acceptance), true);
  assert.equal(canariesAbsent(traceWithPrompt, acceptance), false);
  assert.equal(
    matchesSyntheticTrace({ ...trace, trace_id: "different" }, acceptance),
    false,
  );
});

test("canary absence handles values that JSON.stringify cannot serialize", () => {
  assert.equal(canariesAbsent(undefined, acceptance), true);
  assert.equal(canariesAbsent(undefined, {}), true);
});

test("search acceptance rejects clean and canary-bearing records mixed across columns or records", () => {
  const cleanTrace = {
    trace_id: acceptance.traceId,
    gen_ai_response_model: acceptance.model,
    span_id: "0123456789abcdef",
  };
  const positiveMatch = (response) =>
    response.hits?.some((hit) =>
      matchesSyntheticTrace(hit, {
        traceId: acceptance.traceId,
        model: acceptance.model,
      }),
    );
  const cleanAndPromptLeak = {
    hits: [cleanTrace, { unrelated_column: acceptance.promptCanary }],
  };
  const cleanAndCompletionLeak = {
    hits: [cleanTrace, { message: acceptance.completionCanary }],
  };

  assert.equal(positiveMatch(cleanAndPromptLeak), true);
  assert.equal(positiveMatch(cleanAndCompletionLeak), true);
  assert.throws(
    () =>
      acceptsSyntheticSearchResponse(cleanAndPromptLeak, {
        ...acceptance,
        positiveMatch,
      }),
    /canary detected/i,
  );
  assert.throws(
    () =>
      acceptsSyntheticSearchResponse(cleanAndCompletionLeak, {
        ...acceptance,
        positiveMatch,
      }),
    /canary detected/i,
  );
  assert.equal(
    acceptsSyntheticSearchResponse(
      { hits: [cleanTrace] },
      {
        ...acceptance,
        positiveMatch,
      },
    ),
    true,
  );
});

test("search acceptance rejects canaries in a different Loki stream", () => {
  const response = {
    data: {
      result: [
        {
          values: [
            [
              "1",
              JSON.stringify({
                trace_id: acceptance.traceId,
                payload_dropped: true,
              }),
            ],
          ],
        },
        {
          values: [
            ["2", JSON.stringify({ note: acceptance.completionCanary })],
          ],
        },
      ],
    },
  };
  assert.throws(
    () =>
      acceptsSyntheticSearchResponse(response, {
        ...acceptance,
        positiveMatch: (value) => matchesSyntheticLokiTrace(value, acceptance),
      }),
    /canary detected/i,
  );
});

test("Loki requires the target trace and a redacted record before canary absence passes", () => {
  const response = {
    data: {
      result: [
        {
          values: [
            [
              "1",
              JSON.stringify({
                trace_id: acceptance.traceId,
                payload_dropped: true,
              }),
            ],
          ],
        },
      ],
    },
  };
  assert.equal(matchesSyntheticLokiTrace(response, acceptance), true);
  const leaked = {
    data: { result: [{ values: [["1", acceptance.promptCanary]] }] },
  };
  assert.equal(matchesSyntheticLokiTrace(leaked, acceptance), false);
  assert.equal(canariesAbsent(leaked, acceptance), false);
});

test("Prometheus requires a recent matching sample and does not accept old or canary-bearing data", () => {
  const now = 1_800_000_000_000;
  const response = {
    data: {
      result: [
        {
          metric: {
            __name__: "ai_gateway_requests_total",
            model: acceptance.model,
            provider: "graft-acceptance-provider",
            gateway: "graft-acceptance",
            env: "synthetic-acceptance",
            status_code: "200",
          },
          value: [now / 1000, "1"],
        },
      ],
    },
  };
  assert.equal(
    matchesRecentSyntheticMetric(response, { ...acceptance, now }),
    true,
  );
  assert.equal(
    matchesRecentSyntheticMetric(response, {
      ...acceptance,
      now: now + 601_000,
    }),
    false,
  );
  const leaked = { body: acceptance.completionCanary };
  assert.equal(canariesAbsent(leaked, acceptance), false);
  assert.equal(
    matchesRecentSyntheticMetric(
      {
        data: {
          result: [
            { ...response.data.result[0], body: acceptance.completionCanary },
          ],
        },
      },
      { ...acceptance, now },
    ),
    true,
  );
});

test("Prometheus accepts fixture-specific expected labels", () => {
  const now = 1_700_000_000_000;
  const response = {
    data: {
      result: [
        {
          metric: {
            __name__: "ai_gateway_requests_total",
            model: "smoke-model",
            provider: "smoke-provider",
            gateway: "smoke",
            env: "smoke",
            status_code: "200",
          },
          value: [now / 1000, "1"],
        },
      ],
    },
  };
  assert.equal(
    matchesRecentSyntheticMetric(response, {
      model: "smoke-model",
      provider: "smoke-provider",
      gateway: "smoke",
      env: "smoke",
      now,
    }),
    true,
  );
});

test("Compose validation matches the trusted proxy address and reports a private bind explicitly", () => {
  const config = {
    services: {
      alloy: {
        environment: { OTEL_TRUSTED_PROXY_CIDRS: "192.168.1.10/32" },
        ports: [
          {
            host_ip: "192.168.1.103",
            published: "4318",
            target: 4318,
            protocol: "tcp",
          },
        ],
      },
      cloudflared: { networks: { otel: { ipv4_address: "192.168.1.10" } } },
    },
  };
  const result = verifyOpenObserveCompose(config, {
    expectedLanAddress: "192.168.1.103",
  });
  assert.deepEqual(result, [
    "trusted-proxy=PASS",
    "alloy-listener=PASS (192.168.1.103:4318)",
  ]);
});

test("Compose validation accepts TCP or an omitted protocol and rejects UDP", () => {
  const config = {
    services: {
      alloy: {
        environment: { OTEL_TRUSTED_PROXY_CIDRS: "192.168.1.10/32" },
        ports: [{ host_ip: "192.168.1.103", published: "4318", target: 4318 }],
      },
      cloudflared: { networks: { otel: { ipv4_address: "192.168.1.10" } } },
    },
  };
  assert.deepEqual(
    verifyOpenObserveCompose(config, { expectedLanAddress: "192.168.1.103" }),
    ["trusted-proxy=PASS", "alloy-listener=PASS (192.168.1.103:4318)"],
  );
  assert.throws(
    () =>
      verifyOpenObserveCompose(
        {
          services: {
            ...config.services,
            alloy: {
              ...config.services.alloy,
              ports: [{ ...config.services.alloy.ports[0], protocol: "udp" }],
            },
          },
        },
        { expectedLanAddress: "192.168.1.103" },
      ),
    /publish OTLP\/HTTP port 4318 only/i,
  );
});

test("Compose validation rejects wildcard binds and mismatched trusted proxy addresses", () => {
  const base = {
    services: {
      alloy: {
        environment: { OTEL_TRUSTED_PROXY_CIDRS: "192.168.1.20/32" },
        ports: [{ host_ip: "0.0.0.0", published: "4318", target: 4318 }],
      },
      cloudflared: { networks: { otel: { ipv4_address: "192.168.1.10" } } },
    },
  };
  assert.throws(() => verifyOpenObserveCompose(base), /trusted proxy/i);
  assert.throws(
    () =>
      verifyOpenObserveCompose({
        ...base,
        services: {
          ...base.services,
          alloy: {
            ...base.services.alloy,
            environment: { OTEL_TRUSTED_PROXY_CIDRS: "192.168.1.10/32" },
          },
        },
      }),
    /wildcard/i,
  );
});

test("Compose validation rejects a rendered trusted proxy address that differs from the expected override", () => {
  assert.throws(
    () =>
      verifyOpenObserveCompose(
        {
          services: {
            alloy: {
              environment: {
                OTEL_TRUSTED_PROXY_CIDRS: "192.168.1.10/32",
              },
            },
            cloudflared: {
              networks: { otel: { ipv4_address: "192.168.1.10" } },
            },
          },
        },
        { expectedTrustedProxyAddress: "192.168.1.11" },
      ),
    /does not match OTEL_EXPECTED_TRUSTED_PROXY_ADDRESS/i,
  );
});

test("Compose validation does not pass an override when its trusted proxy address is unknown", () => {
  const result = verifyOpenObserveCompose({
    services: {
      alloy: { environment: { OTEL_TRUSTED_PROXY_CIDRS: "192.168.1.10/32" } },
    },
  });
  assert.match(result[0], /^trusted-proxy=UNVERIFIED/);
  assert.equal(
    verifyOpenObserveCompose(
      {
        services: {
          alloy: {
            environment: { OTEL_TRUSTED_PROXY_CIDRS: "192.168.1.10/32" },
          },
        },
      },
      { expectedTrustedProxyAddress: "192.168.1.10" },
    )[0],
    "trusted-proxy=PASS",
  );
});
