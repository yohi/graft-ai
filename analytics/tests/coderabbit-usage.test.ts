import assert from "node:assert/strict";
import test from "node:test";
import {
  parseCodeRabbitUsage,
  usageEndpointObservations,
} from "../src/coderabbit-usage.js";

const observedAt = new Date("2026-12-13T04:00:00Z");

test("parses available CodeRabbit billing, spending cap, and credit observations in native units", () => {
  const result = parseCodeRabbitUsage(
    {
      organization: { id: "org-fixture", name: "Fixture" },
      billingPeriod: {
        state: "available",
        scope: "user",
        usageBillingConfigured: true,
        usageBillingActive: false,
        callerUsage: {
          login: "fixture",
          reviewsCount: 97,
          spendCents: 125,
          waivedCents: 25,
        },
        resetsAt: "2026-12-30T11:41:02Z",
        reviewSpendingCap: { limitCents: 5_000, isActive: true },
      },
      credits: {
        prepaid: {
          state: "available",
          scope: "subscription",
          reviewAvailableCents: 2_500,
          enrolled: false,
        },
        legacyCli: {
          state: "available",
          scope: "subscription",
          balanceCents: 700,
        },
      },
      includedReviews: { state: "unavailable", reason: "not_supported" },
    },
    observedAt,
  );
  assert.equal(result.status, "partial");
  assert.deepEqual(
    result.observations.map((item) => item.observationKey),
    [
      "billing_period",
      "review_spending_cap",
      "prepaid_credits",
      "legacy_cli_credits",
      "included_reviews",
    ],
  );
  assert.equal(result.observations[0]?.usage, 97);
  assert.equal(result.observations[0]?.unit, "review");
  assert.equal(
    result.observations[0]?.resetAt?.toISOString(),
    "2026-12-30T11:41:02.000Z",
  );
  assert.equal(result.observations[1]?.limit, 5_000);
  assert.equal(result.observations[1]?.unit, "cent");
  assert.equal(result.observations[2]?.remaining, 2_500);
  assert.equal(result.observations[3]?.remaining, 700);
  assert.equal(result.observations[4]?.status, "unsupported");
  assert.equal(result.observations[4]?.usage, null);
});

test("keeps unavailable usage and credits unknown instead of converting them to zero", () => {
  const result = parseCodeRabbitUsage(
    {
      organization: { id: "org-fixture", name: "Fixture" },
      billingPeriod: { state: "unavailable", reason: "forbidden" },
      credits: {
        prepaid: { state: "unavailable", reason: "forbidden" },
        legacyCli: { state: "unavailable", reason: "lookup_failed" },
      },
      includedReviews: { state: "unavailable", reason: "not_supported" },
    },
    observedAt,
  );
  assert.equal(result.status, "blocked");
  assert.ok(
    result.observations.every(
      (item) => item.usage === null && item.remaining === null,
    ),
  );
  assert.equal(result.observations[0]?.status, "blocked");
  assert.equal(result.observations[2]?.status, "failed");
});

test("fails closed on malformed 200 payloads", () => {
  assert.deepEqual(
    parseCodeRabbitUsage({ organization: {}, billingPeriod: {} }, observedAt),
    {
      status: "schema_error",
      observations: [],
    },
  );
});

test("keeps credit endpoint observations separate from usage endpoint observations", () => {
  const parsed = parseCodeRabbitUsage(
    {
      organization: { id: "org-fixture", name: "Fixture" },
      billingPeriod: {
        state: "available",
        scope: "user",
        usageBillingConfigured: true,
        usageBillingActive: false,
        callerUsage: {
          login: "fixture",
          reviewsCount: 2,
          spendCents: 0,
          waivedCents: 0,
        },
        resetsAt: null,
        reviewSpendingCap: null,
      },
      credits: {
        prepaid: {
          state: "available",
          scope: "subscription",
          reviewAvailableCents: 1,
          enrolled: true,
        },
        legacyCli: { state: "unavailable", reason: "not_supported" },
      },
      includedReviews: { state: "unavailable", reason: "not_supported" },
    },
    observedAt,
  );
  assert.deepEqual(
    usageEndpointObservations(parsed.observations).map(
      (item) => item.observationKey,
    ),
    ["billing_period", "review_spending_cap", "included_reviews"],
  );
});
