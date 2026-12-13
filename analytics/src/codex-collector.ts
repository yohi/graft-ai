import { createHash } from "node:crypto";
import type { Pool } from "pg";
import {
  recordProviderCollectionStatus,
  upsertProviderUsageObservation,
  withTransaction,
} from "./store.js";
import {
  readCodexRateLimits,
  type CodexAppServerOptions,
  type CodexQuotaResult,
} from "./codex-app-server.js";

export interface CodexCollectResult {
  provider: "codex";
  sourceId: "codex_app_server";
  status: "success" | "partial" | "empty" | "schema_error" | "failed";
  windows: number;
}

function snapshotHash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function mapStatus(
  status: CodexQuotaResult["status"],
): CodexCollectResult["status"] {
  return status === "timeout" ? "failed" : status;
}

export async function persistCodexRateLimits(
  pool: Pool,
  result: CodexQuotaResult,
  observedAt = new Date(),
): Promise<CodexCollectResult> {
  const status = mapStatus(result.status);
  await withTransaction(pool, async (client) => {
    if (result.status === "success") {
      for (const window of result.windows) {
        const state = {
          windowId: window.windowId,
          usageRatio: window.usageRatio,
          resetAt: window.resetAt?.toISOString() ?? null,
          durationMinutes: window.durationMinutes,
        };
        await upsertProviderUsageObservation(client, {
          provider: "codex",
          sourceId: "codex_app_server",
          observationKey: `quota:${window.windowId}`,
          observedAt,
          scope: "codex_subscription",
          windowId: window.windowId,
          unit: "ratio",
          periodEndsAt: window.resetAt,
          resetAt: window.resetAt,
          usageRatio: window.usageRatio,
          status: "success",
          snapshotHash: snapshotHash(state),
          details: {
            durationMinutes: window.durationMinutes,
            surface: "codex_app_server",
            chatgptWebUsage: "not_collected",
          },
        });
      }
    } else {
      await upsertProviderUsageObservation(client, {
        provider: "codex",
        sourceId: "codex_app_server",
        observationKey: "rate_limits",
        observedAt,
        scope: "codex_subscription",
        status:
          result.status === "empty"
            ? "empty"
            : result.status === "schema_error"
              ? "schema_error"
              : "failed",
        snapshotHash: snapshotHash({ status: result.status }),
        details: {
          surface: "codex_app_server",
          chatgptWebUsage: "not_collected",
        },
      });
    }
    await recordProviderCollectionStatus(client, {
      provider: "codex",
      sourceId: "codex_app_server",
      observedAt,
      status:
        status === "success"
          ? "success"
          : status === "empty"
            ? "empty"
            : status === "schema_error"
              ? "schema_error"
              : "failed",
      coverage: {
        windows: result.status === "success" ? result.windows.length : 0,
      },
      ...(status === "failed"
        ? {
            errorCode:
              result.status === "timeout" ? "timeout" : "app_server_failed",
          }
        : {}),
    });
  });
  return {
    provider: "codex",
    sourceId: "codex_app_server",
    status,
    windows: result.status === "success" ? result.windows.length : 0,
  };
}

export async function collectCodexUsage(
  pool: Pool,
  options: CodexAppServerOptions & { observedAt?: Date } = {},
): Promise<CodexCollectResult> {
  const observedAt = options.observedAt ?? new Date();
  const result = await readCodexRateLimits(options);
  return persistCodexRateLimits(pool, result, observedAt);
}
