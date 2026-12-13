import assert from "node:assert/strict";
import test from "node:test";
import {
  parseCodexRateLimits,
  readCodexRateLimits,
} from "../src/codex-app-server.js";

test("parses every named Codex rate-limit window and keeps unknown fields unknown", () => {
  const result = parseCodexRateLimits({
    rateLimitsByLimitId: {
      codex: {
        primary: {
          usedPercent: 25,
          windowDurationMins: 300,
          resetsAt: 1_800_000_000,
        },
        secondary: {
          usedPercent: 5,
          windowDurationMins: 10_080,
          resetsAt: 1_800_500_000,
        },
      },
      extra: {
        primary: { usedPercent: 0, windowDurationMins: 60, resetsAt: null },
      },
    },
  });
  assert.equal(result.status, "success");
  if (result.status !== "success") return;
  assert.deepEqual(result.windows, [
    {
      windowId: "codex:primary",
      period: "session",
      unit: "ratio",
      usageRatio: 0.25,
      resetAt: new Date(1_800_000_000_000),
      observedAt: result.windows[0]?.observedAt,
      durationMinutes: 300,
    },
    {
      windowId: "codex:secondary",
      period: "weekly",
      unit: "ratio",
      usageRatio: 0.05,
      resetAt: new Date(1_800_500_000_000),
      observedAt: result.windows[0]?.observedAt,
      durationMinutes: 10_080,
    },
    {
      windowId: "extra:primary",
      period: "rolling",
      unit: "ratio",
      usageRatio: 0,
      resetAt: null,
      observedAt: result.windows[0]?.observedAt,
      durationMinutes: 60,
    },
  ]);
});

test("does not treat an empty or malformed rate-limit response as zero usage", () => {
  assert.deepEqual(parseCodexRateLimits({ rateLimitsByLimitId: {} }), {
    status: "empty",
    windows: [],
  });
  assert.deepEqual(
    parseCodexRateLimits({
      rateLimitsByLimitId: {
        codex: { primary: { usedPercent: 140, windowDurationMins: 5 } },
      },
    }),
    { status: "schema_error", windows: [] },
  );
});

test("performs only the app-server handshake and the read-only rate-limit request", async () => {
  const script = `
    let input = "";
    process.stdin.on("data", (chunk) => {
      input += chunk;
      for (;;) {
        const index = input.indexOf("\\n");
        if (index < 0) break;
        const line = input.slice(0, index);
        input = input.slice(index + 1);
        const request = JSON.parse(line);
        if (request.id === 0) process.stdout.write(JSON.stringify({ id: 0, result: {} }) + "\\n");
        if (request.method === "account/rateLimits/read") {
          process.stdout.write(JSON.stringify({ id: 1, result: { rateLimitsByLimitId: {
            primary: { primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1800000000 } }
          } } }) + "\\n");
        }
      }
    });
  `;
  const result = await readCodexRateLimits({
    command: process.execPath,
    args: ["-e", script],
    timeoutMs: 1_000,
  });
  assert.equal(result.status, "success");
  if (result.status === "success") {
    assert.equal(result.windows.length, 1);
    assert.equal(result.windows[0]?.usageRatio, 0.12);
    assert.equal(result.windows[0]?.windowId, "primary:primary");
  }
});

test("returns a timeout state and terminates a stalled local app server", async () => {
  const script = "process.stdin.resume()";
  const result = await readCodexRateLimits({
    command: process.execPath,
    args: ["-e", script],
    timeoutMs: 20,
  });
  assert.deepEqual(result, { status: "timeout", windows: [] });
});
