import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface CodexQuotaWindow {
  windowId: string;
  period: "session" | "weekly" | "rolling";
  unit: "ratio";
  usageRatio: number;
  resetAt: Date | null;
  observedAt: Date;
  durationMinutes: number;
}

export type CodexQuotaResult =
  | { status: "success"; windows: CodexQuotaWindow[] }
  | { status: "empty" | "schema_error" | "failed" | "timeout"; windows: [] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseCodexRateLimits(
  value: unknown,
  observedAt = new Date(),
): CodexQuotaResult {
  if (!isRecord(value)) return { status: "schema_error", windows: [] };
  const response = isRecord(value["result"]) ? value["result"] : value;
  const buckets = isRecord(response["rateLimitsByLimitId"])
    ? response["rateLimitsByLimitId"]
    : isRecord(response["rateLimits"])
      ? {
          [String(response["rateLimits"]["limitId"] ?? "default")]:
            response["rateLimits"],
        }
      : null;
  if (!buckets) return { status: "schema_error", windows: [] };

  const windows: CodexQuotaWindow[] = [];
  for (const [limitId, rawBucket] of Object.entries(buckets)) {
    if (!isRecord(rawBucket)) return { status: "schema_error", windows: [] };
    for (const name of ["primary", "secondary"]) {
      const rawWindow = rawBucket[name];
      if (rawWindow === undefined || rawWindow === null) continue;
      if (!isRecord(rawWindow)) return { status: "schema_error", windows: [] };
      const usedPercent = rawWindow["usedPercent"];
      const durationMinutes = rawWindow["windowDurationMins"];
      const resetSeconds = rawWindow["resetsAt"];
      if (
        typeof usedPercent !== "number" ||
        !Number.isFinite(usedPercent) ||
        usedPercent < 0 ||
        usedPercent > 100 ||
        typeof durationMinutes !== "number" ||
        !Number.isSafeInteger(durationMinutes) ||
        durationMinutes <= 0 ||
        (resetSeconds !== null &&
          resetSeconds !== undefined &&
          (typeof resetSeconds !== "number" ||
            !Number.isSafeInteger(resetSeconds) ||
            resetSeconds <= 0))
      ) {
        return { status: "schema_error", windows: [] };
      }
      windows.push({
        windowId: `${limitId}:${name}`,
        period:
          durationMinutes === 300
            ? "session"
            : durationMinutes === 10_080
              ? "weekly"
              : "rolling",
        unit: "ratio",
        usageRatio: usedPercent / 100,
        resetAt:
          typeof resetSeconds === "number" && resetSeconds > 0
            ? new Date(resetSeconds * 1_000)
            : null,
        observedAt,
        durationMinutes,
      });
    }
  }
  return windows.length
    ? { status: "success", windows }
    : { status: "empty", windows: [] };
}

export interface CodexAppServerOptions {
  command?: string;
  args?: string[];
  timeoutMs?: number;
}

interface RpcResponse {
  id?: unknown;
  result?: unknown;
  error?: unknown;
}

export async function readCodexRateLimits(
  options: CodexAppServerOptions = {},
): Promise<CodexQuotaResult> {
  const timeoutMs = options.timeoutMs ?? 30_000;
  const cwd = await mkdtemp(join(tmpdir(), "graft-ai-codex-"));
  const child = spawn(
    options.command ?? "codex",
    options.args ?? ["app-server"],
    {
      cwd,
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
    },
  );
  let output = "";
  let closed = false;
  const pending = new Map<
    number,
    { resolve: (value: RpcResponse) => void; reject: (error: Error) => void }
  >();

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    output += chunk;
    if (output.length > 4 * 1024 * 1024) {
      for (const request of pending.values())
        request.reject(new Error("response limit exceeded"));
      pending.clear();
      child.kill("SIGTERM");
      return;
    }
    let newline = output.indexOf("\n");
    while (newline >= 0) {
      const line = output.slice(0, newline);
      output = output.slice(newline + 1);
      newline = output.indexOf("\n");
      try {
        const message: unknown = JSON.parse(line);
        if (!isRecord(message) || typeof message["id"] !== "number") continue;
        const response = message as RpcResponse;
        const request = pending.get(response.id as number);
        if (request) {
          pending.delete(response.id as number);
          request.resolve(response);
        }
      } catch {
        // Ignore non-JSON server output; only matching RPC responses are consumed.
      }
    }
  });
  child.on("error", () => {
    closed = true;
    for (const request of pending.values())
      request.reject(new Error("app server process failed"));
    pending.clear();
  });
  child.on("close", () => {
    closed = true;
    for (const request of pending.values())
      request.reject(new Error("app server process closed"));
    pending.clear();
  });

  const request = (
    id: number,
    method: string,
    params?: Record<string, unknown>,
  ): Promise<RpcResponse> =>
    new Promise((resolve, reject) => {
      if (closed || !child.stdin.writable) {
        reject(new Error("app server process unavailable"));
        return;
      }
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error("app server response timeout"));
      }, timeoutMs);
      pending.set(id, {
        resolve: (response) => {
          clearTimeout(timer);
          if (response.error !== undefined || response.result === undefined) {
            reject(new Error("app server RPC failed"));
          } else {
            resolve(response);
          }
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      const message = { id, method, ...(params ? { params } : {}) };
      child.stdin.write(`${JSON.stringify(message)}\n`, (error) => {
        if (error) {
          const active = pending.get(id);
          pending.delete(id);
          active?.reject(new Error("app server request write failed"));
        }
      });
    });

  try {
    await request(0, "initialize", {
      clientInfo: {
        name: "graft-ai-analytics",
        title: "graft-ai local collector",
        version: "0.1.0",
      },
    });
    child.stdin.write(
      `${JSON.stringify({ method: "initialized", params: {} })}\n`,
    );
    const response = await request(1, "account/rateLimits/read");
    return parseCodexRateLimits(response, new Date());
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === "app server response timeout"
    ) {
      return { status: "timeout", windows: [] };
    }
    return { status: "failed", windows: [] };
  } finally {
    child.stdin.end();
    if (!closed) {
      child.kill("SIGTERM");
      await Promise.race([
        new Promise<void>((resolve) => child.once("close", () => resolve())),
        new Promise<void>((resolve) => setTimeout(resolve, 3_000)),
      ]);
      if (!closed) child.kill("SIGKILL");
    }
    await rm(cwd, { recursive: true, force: true });
  }
}
