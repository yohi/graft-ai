import { constants } from "node:fs";
import { open, lstat } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Pool } from "pg";
import {
  recordProviderCollectionStatus,
  upsertProviderUsageObservation,
  withTransaction,
  type ProviderUsageObservationInput,
} from "./store.js";

type SectionStatus = "success" | "unsupported" | "blocked" | "failed";
export type CodeRabbitUsageStatus =
  "success" | "partial" | "empty" | "blocked" | "failed" | "schema_error";

export interface CodeRabbitUsageParseResult {
  status: CodeRabbitUsageStatus;
  observations: ProviderUsageObservationInput[];
}

export interface CodeRabbitCollectResult {
  provider: "coderabbit";
  sourceId: "coderabbit-usage";
  status: CodeRabbitUsageStatus;
  observations: number;
  errorCode?: string;
}

export function usageEndpointObservations(
  observations: readonly ProviderUsageObservationInput[],
): ProviderUsageObservationInput[] {
  return observations.filter((item) =>
    ["billing_period", "review_spending_cap", "included_reviews"].includes(
      item.observationKey,
    ),
  );
}

export const DEFAULT_CODERABBIT_KEY_FILE = resolve(
  homedir(),
  ".config/coderabbit/api-key",
);
const API_BASE = "https://api.coderabbit.ai/v1";
const MAX_RESPONSE_BYTES = 1_048_576;
const TIMEOUT_MS = 15_000;
const MAX_ATTEMPTS = 3;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function positiveOrZeroInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function reasonStatus(reason: string): SectionStatus {
  if (reason === "forbidden") return "blocked";
  if (reason === "lookup_failed") return "failed";
  return "unsupported";
}

function unavailableSection(
  value: unknown,
): { status: SectionStatus; reason: string } | null {
  if (
    !isRecord(value) ||
    value["state"] !== "unavailable" ||
    typeof value["reason"] !== "string"
  ) {
    return null;
  }
  if (
    !["forbidden", "lookup_failed", "not_supported", "not_available"].includes(
      value["reason"],
    )
  ) {
    return null;
  }
  return { status: reasonStatus(value["reason"]), reason: value["reason"] };
}

function observation(
  observationKey: string,
  scope: string,
  observedAt: Date,
  status: ProviderUsageObservationInput["status"],
  values: Partial<ProviderUsageObservationInput> = {},
  details: Record<string, unknown> = {},
): ProviderUsageObservationInput {
  return {
    provider: "coderabbit",
    sourceId: "coderabbit-usage",
    observationKey,
    observedAt,
    scope,
    status,
    usage: null,
    limit: null,
    usageRatio: null,
    remaining: null,
    snapshotHash: `${status}:${JSON.stringify(values)}:${JSON.stringify(details)}`,
    details,
    ...values,
  };
}

function sectionStatus(
  status: SectionStatus,
): ProviderUsageObservationInput["status"] {
  if (status === "success") return "success";
  if (status === "unsupported") return "unsupported";
  if (status === "blocked") return "blocked";
  return "failed";
}

function validateCreditSection(
  value: unknown,
  key: "prepaid" | "legacyCli",
  observedAt: Date,
): {
  observation: ProviderUsageObservationInput;
  status: SectionStatus;
} | null {
  const unavailable = unavailableSection(value);
  if (unavailable) {
    return {
      status: unavailable.status,
      observation: observation(
        key === "prepaid" ? "prepaid_credits" : "legacy_cli_credits",
        "subscription_credit",
        observedAt,
        sectionStatus(unavailable.status),
        {},
        { reason: unavailable.reason },
      ),
    };
  }
  if (
    !isRecord(value) ||
    value["state"] !== "available" ||
    value["scope"] !== "subscription"
  ) {
    return null;
  }
  if (key === "prepaid") {
    if (!positiveOrZeroInteger(value["reviewAvailableCents"])) return null;
    if (
      value["enrolled"] !== undefined &&
      typeof value["enrolled"] !== "boolean"
    )
      return null;
    return {
      status: "success",
      observation: observation(
        "prepaid_credits",
        "subscription_credit",
        observedAt,
        "success",
        { unit: "cent", remaining: value["reviewAvailableCents"] },
        { enrolled: value["enrolled"] ?? null },
      ),
    };
  }
  if (!positiveOrZeroInteger(value["balanceCents"])) return null;
  return {
    status: "success",
    observation: observation(
      "legacy_cli_credits",
      "subscription_credit",
      observedAt,
      "success",
      { unit: "cent", remaining: value["balanceCents"] },
    ),
  };
}

export function parseCodeRabbitUsage(
  value: unknown,
  observedAt = new Date(),
): CodeRabbitUsageParseResult {
  if (!isRecord(value)) return { status: "schema_error", observations: [] };
  const organization = value["organization"];
  const billingPeriod = value["billingPeriod"];
  const credits = value["credits"];
  const includedReviews = value["includedReviews"];
  if (
    !isRecord(organization) ||
    typeof organization["id"] !== "string" ||
    typeof organization["name"] !== "string" ||
    !isRecord(billingPeriod) ||
    !isRecord(credits) ||
    !("prepaid" in credits) ||
    !("legacyCli" in credits)
  ) {
    return { status: "schema_error", observations: [] };
  }

  const observations: ProviderUsageObservationInput[] = [];
  const statuses: SectionStatus[] = [];
  const unavailableBilling = unavailableSection(billingPeriod);
  if (unavailableBilling) {
    statuses.push(unavailableBilling.status);
    observations.push(
      observation(
        "billing_period",
        "caller_billing_period",
        observedAt,
        sectionStatus(unavailableBilling.status),
        {},
        { reason: unavailableBilling.reason, billingScope: "caller" },
      ),
    );
  } else {
    const usage = isRecord(billingPeriod["callerUsage"])
      ? billingPeriod["callerUsage"]
      : null;
    const cap = billingPeriod["reviewSpendingCap"];
    const capValue =
      cap === null ||
      (isRecord(cap) &&
        (cap["limitCents"] === null ||
          positiveOrZeroInteger(cap["limitCents"])) &&
        typeof cap["isActive"] === "boolean");
    const resetAt =
      billingPeriod["resetsAt"] === null
        ? null
        : typeof billingPeriod["resetsAt"] === "string"
          ? new Date(billingPeriod["resetsAt"])
          : null;
    if (
      billingPeriod["state"] !== "available" ||
      billingPeriod["scope"] !== "user" ||
      typeof billingPeriod["usageBillingConfigured"] !== "boolean" ||
      typeof billingPeriod["usageBillingActive"] !== "boolean" ||
      !usage ||
      typeof usage["login"] !== "string" ||
      !positiveOrZeroInteger(usage["reviewsCount"]) ||
      !positiveOrZeroInteger(usage["spendCents"]) ||
      !positiveOrZeroInteger(usage["waivedCents"]) ||
      !capValue ||
      (billingPeriod["resetsAt"] !== null &&
        (!(resetAt instanceof Date) || Number.isNaN(resetAt.getTime())))
    ) {
      return { status: "schema_error", observations: [] };
    }
    statuses.push("success");
    observations.push(
      observation(
        "billing_period",
        "caller_billing_period",
        observedAt,
        "success",
        { usage: usage["reviewsCount"], unit: "review", resetAt },
        {
          billingScope: "caller",
          spendCents: usage["spendCents"],
          waivedCents: usage["waivedCents"],
          usageBillingConfigured: billingPeriod["usageBillingConfigured"],
          usageBillingActive: billingPeriod["usageBillingActive"],
        },
      ),
    );
    if (cap === null) {
      statuses.push("success");
      observations.push(
        observation(
          "review_spending_cap",
          "subscription_spending_cap",
          observedAt,
          "success",
          {
            limit: null,
            unit: "cent",
          },
          { active: null },
        ),
      );
    } else if (isRecord(cap)) {
      statuses.push("success");
      observations.push(
        observation(
          "review_spending_cap",
          "subscription_spending_cap",
          observedAt,
          "success",
          { limit: cap["limitCents"] as number | null, unit: "cent" },
          { active: cap["isActive"] },
        ),
      );
    }
  }

  for (const key of ["prepaid", "legacyCli"] as const) {
    const parsed = validateCreditSection(credits[key], key, observedAt);
    if (!parsed) return { status: "schema_error", observations: [] };
    statuses.push(parsed.status);
    observations.push(parsed.observation);
  }

  const includedUnavailable = unavailableSection(includedReviews);
  if (!includedUnavailable) return { status: "schema_error", observations: [] };
  statuses.push(includedUnavailable.status);
  observations.push(
    observation(
      "included_reviews",
      "included_review_availability",
      observedAt,
      sectionStatus(includedUnavailable.status),
      {},
      { reason: includedUnavailable.reason },
    ),
  );

  const successes = statuses.filter((status) => status === "success").length;
  const status: CodeRabbitUsageStatus =
    successes === statuses.length
      ? "success"
      : successes > 0
        ? "partial"
        : statuses.includes("blocked")
          ? "blocked"
          : statuses.includes("failed")
            ? "failed"
            : "empty";
  return { status, observations };
}

export async function readCodeRabbitApiKey(
  path = DEFAULT_CODERABBIT_KEY_FILE,
): Promise<string> {
  const info = await lstat(path);
  if (
    !info.isFile() ||
    info.isSymbolicLink() ||
    (process.getuid && info.uid !== process.getuid())
  ) {
    throw new Error("unsafe CodeRabbit API key file");
  }
  if ((info.mode & 0o077) !== 0 || info.size <= 0 || info.size > 8_192) {
    throw new Error("unsafe CodeRabbit API key file");
  }
  const handle = await open(
    path,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
  );
  try {
    const actual = await handle.stat();
    if (
      !actual.isFile() ||
      actual.ino !== info.ino ||
      actual.dev !== info.dev
    ) {
      throw new Error("unsafe CodeRabbit API key file");
    }
    const key = (await handle.readFile("utf8")).trim();
    if (!key || /[\r\n]/.test(key))
      throw new Error("invalid CodeRabbit API key file");
    return key;
  } finally {
    await handle.close();
  }
}

async function getJson(
  path: string,
  apiKey: string,
  fetchFn: typeof fetch,
): Promise<unknown> {
  let lastError = "network";
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    let response: Response;
    try {
      response = await fetchFn(`${API_BASE}${path}`, {
        method: "GET",
        headers: {
          "x-coderabbitai-api-key": apiKey,
          Accept: "application/json",
        },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (error) {
      lastError =
        error instanceof Error && error.name === "TimeoutError"
          ? "timeout"
          : "network";
      if (attempt + 1 < MAX_ATTEMPTS) {
        await sleep(200 * 2 ** attempt);
        continue;
      }
      throw new Error(lastError);
    }
    if (response.ok) {
      const body = await response.text();
      if (body.length > MAX_RESPONSE_BYTES) throw new Error("schema");
      try {
        return JSON.parse(body) as unknown;
      } catch {
        throw new Error("schema");
      }
    }
    if (response.status === 401) throw new Error("auth");
    if (response.status === 403) throw new Error("forbidden");
    if (response.status === 429) {
      const retryAfter = Number(response.headers.get("retry-after"));
      const wait =
        Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1_000 : 0;
      if (attempt + 1 < MAX_ATTEMPTS && wait > 0 && wait <= 2_000) {
        await sleep(wait);
        continue;
      }
      throw new Error("rate_limit");
    }
    if (response.status >= 500) {
      lastError = "upstream_5xx";
      if (attempt + 1 < MAX_ATTEMPTS) {
        await sleep(200 * 2 ** attempt);
        continue;
      }
      throw new Error(lastError);
    }
    throw new Error("upstream_4xx");
  }
  throw new Error(lastError);
}

function parseCreditsResponse(
  value: unknown,
  observedAt: Date,
): ProviderUsageObservationInput[] | null {
  if (!isRecord(value)) return null;
  const prepaid = validateCreditSection(
    value["prepaid"],
    "prepaid",
    observedAt,
  );
  const legacy = validateCreditSection(
    value["legacyCli"],
    "legacyCli",
    observedAt,
  );
  return prepaid && legacy ? [prepaid.observation, legacy.observation] : null;
}

function errorCode(error: unknown): string {
  return error instanceof Error &&
    [
      "auth",
      "forbidden",
      "rate_limit",
      "timeout",
      "network",
      "upstream_4xx",
      "upstream_5xx",
      "schema",
    ].includes(error.message)
    ? error.message
    : "internal";
}

async function recordCreditsNotAttempted(
  client: Parameters<typeof recordProviderCollectionStatus>[0],
  observedAt: Date,
  status: "blocked" | "failed" | "schema_error",
  code: string,
): Promise<void> {
  await recordProviderCollectionStatus(client, {
    provider: "coderabbit",
    sourceId: "coderabbit-credits",
    observedAt,
    status,
    coverage: {
      prepaid: "not_attempted",
      legacyCli: "not_attempted",
    },
    errorCode: code,
  });
}

export async function collectCodeRabbitUsage(
  pool: Pool,
  options: {
    keyPath?: string;
    fetchFn?: typeof fetch;
    observedAt?: Date;
  } = {},
): Promise<CodeRabbitCollectResult> {
  const observedAt = options.observedAt ?? new Date();
  let key: string;
  try {
    key = await readCodeRabbitApiKey(
      options.keyPath ?? DEFAULT_CODERABBIT_KEY_FILE,
    );
  } catch {
    await withTransaction(pool, async (client) => {
      await recordProviderCollectionStatus(client, {
        provider: "coderabbit",
        sourceId: "coderabbit-usage",
        observedAt,
        status: "blocked",
        coverage: { usage: "not_collected", credits: "not_collected" },
        errorCode: "credential_unavailable",
      });
      await recordCreditsNotAttempted(
        client,
        observedAt,
        "blocked",
        "credential_unavailable",
      );
    });
    return {
      provider: "coderabbit",
      sourceId: "coderabbit-usage",
      status: "blocked",
      observations: 0,
      errorCode: "credential_unavailable",
    };
  }
  const fetchFn = options.fetchFn ?? fetch;
  let parsed: CodeRabbitUsageParseResult;
  try {
    parsed = parseCodeRabbitUsage(
      await getJson("/usage", key, fetchFn),
      observedAt,
    );
  } catch (error) {
    const code = errorCode(error);
    const status =
      code === "auth" || code === "forbidden"
        ? "blocked"
        : code === "schema"
          ? "schema_error"
          : "failed";
    await withTransaction(pool, async (client) => {
      await recordProviderCollectionStatus(client, {
        provider: "coderabbit",
        sourceId: "coderabbit-usage",
        observedAt,
        status,
        coverage: { usage: status, credits: "not_attempted" },
        errorCode: code,
      });
      await recordCreditsNotAttempted(client, observedAt, status, code);
    });
    return {
      provider: "coderabbit",
      sourceId: "coderabbit-usage",
      status:
        status === "schema_error"
          ? "schema_error"
          : status === "blocked"
            ? "blocked"
            : "failed",
      observations: 0,
      errorCode: code,
    };
  }
  if (parsed.status === "schema_error") {
    await withTransaction(pool, async (client) => {
      await recordProviderCollectionStatus(client, {
        provider: "coderabbit",
        sourceId: "coderabbit-usage",
        observedAt,
        status: "schema_error",
        coverage: { usage: "schema_error", credits: "not_attempted" },
        errorCode: "schema",
      });
      await recordCreditsNotAttempted(
        client,
        observedAt,
        "schema_error",
        "schema",
      );
    });
    return {
      provider: "coderabbit",
      sourceId: "coderabbit-usage",
      status: "schema_error",
      observations: 0,
      errorCode: "schema",
    };
  }

  let creditObservations: ProviderUsageObservationInput[] = [];
  let creditsError: string | undefined;
  try {
    const credits = parseCreditsResponse(
      await getJson("/credits", key, fetchFn),
      observedAt,
    );
    if (!credits) throw new Error("schema");
    creditObservations = credits;
  } catch (error) {
    creditsError = errorCode(error);
  }
  const allObservations = [
    ...usageEndpointObservations(parsed.observations),
    ...creditObservations.map((item) => ({
      ...item,
      sourceId: "coderabbit-credits",
    })),
  ];
  await withTransaction(pool, async (client) => {
    for (const item of allObservations)
      await upsertProviderUsageObservation(client, item);
    const creditStatus =
      creditsError !== undefined
        ? creditsError === "forbidden" || creditsError === "auth"
          ? "blocked"
          : creditsError === "schema"
            ? "schema_error"
            : "failed"
        : creditObservations.every((item) => item.status === "success")
          ? "success"
          : "partial";
    await recordProviderCollectionStatus(client, {
      provider: "coderabbit",
      sourceId: "coderabbit-usage",
      observedAt,
      status:
        parsed.status === "success"
          ? creditsError
            ? "partial"
            : "success"
          : parsed.status,
      coverage: {
        usage: parsed.status,
        credits: creditStatus,
        includedReviews:
          parsed.observations.find(
            (item) => item.observationKey === "included_reviews",
          )?.status ?? "unknown",
      },
      ...(creditsError ? { errorCode: creditsError } : {}),
    });
    await recordProviderCollectionStatus(client, {
      provider: "coderabbit",
      sourceId: "coderabbit-credits",
      observedAt,
      status: creditStatus,
      coverage: {
        prepaid:
          creditObservations.find(
            (item) => item.observationKey === "prepaid_credits",
          )?.status ?? "unknown",
        legacyCli:
          creditObservations.find(
            (item) => item.observationKey === "legacy_cli_credits",
          )?.status ?? "unknown",
      },
      ...(creditsError ? { errorCode: creditsError } : {}),
    });
  });
  const status =
    creditsError && parsed.status === "success" ? "partial" : parsed.status;
  return {
    provider: "coderabbit",
    sourceId: "coderabbit-usage",
    status,
    observations: allObservations.length,
    ...(creditsError ? { errorCode: creditsError } : {}),
  };
}
