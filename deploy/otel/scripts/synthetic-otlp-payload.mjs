// Synthetic OTLP trace shared by the smoke tests. Both smoke scripts assert on
// these attribute values after delivery.
export const traceId = Buffer.from(
  "00112233445566778899aabbccddeeff",
  "hex",
).toString("base64");
const spanId = Buffer.from("0112233445566778", "hex").toString("base64");
export const traceIdHex = "00112233445566778899aabbccddeeff";
const now = BigInt(Date.now()) * 1_000_000n;
export const body = {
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
                  key: "gen_ai.response.model",
                  value: { stringValue: "smoke-response-model" },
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
