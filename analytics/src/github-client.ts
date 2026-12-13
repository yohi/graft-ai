import { setTimeout as sleep } from "node:timers/promises";

export type GitHubApiErrorKind =
  | "auth"
  | "forbidden"
  | "rate_limit"
  | "timeout"
  | "network"
  | "http"
  | "schema";

export class GitHubApiError extends Error {
  constructor(
    readonly kind: GitHubApiErrorKind,
    readonly status?: number,
  ) {
    super(`GitHub API request failed (${kind}${status ? `, ${status}` : ""})`);
    this.name = "GitHubApiError";
  }
}

export interface PaginationOptions {
  maxPages?: number;
  nextUrl?: string | null;
  onPage?: (
    pageUrl: string,
    items: readonly unknown[],
    nextUrl: string | null,
  ) => Promise<void>;
}

export interface PaginationResult<T> {
  items: T[];
  pagesFetched: number;
  complete: boolean;
  nextUrl: string | null;
}

export interface GraphQLResult<T> {
  data: T;
  errorsCount: number;
}

type FetchFunction = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

const API_ORIGIN = "https://api.github.com";
const MAX_ATTEMPTS = 3;
const MAX_RETRY_WAIT_MS = 2_000;

function nextPageUrl(linkHeader: string | null): string | null {
  if (!linkHeader) return null;
  let cursor = 0;
  while (cursor < linkHeader.length) {
    const opening = linkHeader.indexOf("<", cursor);
    if (opening < 0) return null;
    const closing = linkHeader.indexOf(">", opening + 1);
    if (closing < 0) return null;
    const separator = linkHeader.indexOf(",", closing + 1);
    const parameters = linkHeader
      .slice(closing + 1, separator < 0 ? linkHeader.length : separator)
      .split(";")
      .map((parameter) => parameter.trim().toLowerCase());
    if (parameters.includes('rel="next"') || parameters.includes("rel=next")) {
      return linkHeader.slice(opening + 1, closing);
    }
    if (separator < 0) return null;
    cursor = separator + 1;
  }
  return null;
}

export class GitHubClient {
  constructor(
    private readonly token: string,
    private readonly fetchFn: FetchFunction = fetch,
    private readonly timeoutMs = 15_000,
    private readonly sleepFn: (milliseconds: number) => Promise<void> = (
      milliseconds,
    ) => sleep(milliseconds).then(() => undefined),
  ) {}

  private resolveUrl(url: string): URL {
    const resolved = new URL(url, API_ORIGIN);
    if (resolved.origin !== API_ORIGIN) throw new GitHubApiError("schema");
    return resolved;
  }

  private async request(url: URL, init: RequestInit): Promise<Response> {
    let lastKind: GitHubApiErrorKind = "network";
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      let response: Response;
      try {
        response = await this.fetchFn(url, {
          ...init,
          headers: {
            Accept: "application/vnd.github+json",
            Authorization: `Bearer ${this.token}`,
            "X-GitHub-Api-Version": "2022-11-28",
            ...init.headers,
          },
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (error) {
        const timedOut =
          (typeof error === "object" &&
            error !== null &&
            "name" in error &&
            error.name === "TimeoutError") ||
          (error instanceof Error && error.name === "AbortError");
        lastKind = timedOut ? "timeout" : "network";
        if (attempt + 1 >= MAX_ATTEMPTS) break;
        await this.sleepFn(200 * 2 ** attempt);
        continue;
      }

      if (response.ok) return response;
      if (response.status === 401) throw new GitHubApiError("auth", 401);
      const rateLimited =
        response.status === 429 ||
        (response.status === 403 &&
          (response.headers.get("x-ratelimit-remaining") === "0" ||
            response.headers.has("retry-after")));
      if (rateLimited) {
        const retryAfter = Number(response.headers.get("retry-after"));
        const waitMs =
          Number.isFinite(retryAfter) && retryAfter > 0
            ? retryAfter * 1_000
            : null;
        if (
          waitMs !== null &&
          waitMs <= MAX_RETRY_WAIT_MS &&
          attempt + 1 < MAX_ATTEMPTS
        ) {
          await this.sleepFn(waitMs);
          continue;
        }
        throw new GitHubApiError("rate_limit", response.status);
      }
      if (response.status === 403) throw new GitHubApiError("forbidden", 403);
      if (response.status >= 500) {
        lastKind = "http";
        if (attempt + 1 < MAX_ATTEMPTS) {
          await this.sleepFn(200 * 2 ** attempt);
          continue;
        }
      } else {
        throw new GitHubApiError("http", response.status);
      }
    }
    throw new GitHubApiError(lastKind);
  }

  async getJson<T>(url: string): Promise<T> {
    const response = await this.request(this.resolveUrl(url), {
      method: "GET",
    });
    try {
      return (await response.json()) as T;
    } catch {
      throw new GitHubApiError("schema");
    }
  }

  async postGraphQL<T>(
    query: string,
    variables: Record<string, unknown>,
  ): Promise<GraphQLResult<T>> {
    const response = await this.request(new URL("/graphql", API_ORIGIN), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables }),
    });
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new GitHubApiError("schema");
    }
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      throw new GitHubApiError("schema");
    }
    const record = body as Record<string, unknown>;
    if (typeof record["data"] !== "object" || record["data"] === null) {
      throw new GitHubApiError("schema");
    }
    const errorsCount = Array.isArray(record["errors"])
      ? record["errors"].length
      : 0;
    return { data: record["data"] as T, errorsCount };
  }

  async paginate<T>(
    initialUrl: string,
    options: PaginationOptions = {},
  ): Promise<PaginationResult<T>> {
    const maxPages = Math.max(1, Math.min(options.maxPages ?? 10, 10));
    let currentUrl = options.nextUrl
      ? this.resolveUrl(options.nextUrl).toString()
      : initialUrl;
    let pagesFetched = 0;
    const items: T[] = [];

    while (currentUrl && pagesFetched < maxPages) {
      const pageUrl = this.resolveUrl(currentUrl);
      const response = await this.request(pageUrl, { method: "GET" });
      let page: unknown;
      try {
        page = await response.json();
      } catch {
        throw new GitHubApiError("schema");
      }
      if (!Array.isArray(page)) throw new GitHubApiError("schema");
      items.push(...(page as T[]));
      pagesFetched += 1;
      const next = nextPageUrl(response.headers.get("link"));
      currentUrl = next ? this.resolveUrl(next).toString() : "";
      await options.onPage?.(pageUrl.toString(), page, currentUrl || null);
    }
    return {
      items,
      pagesFetched,
      complete: currentUrl.length === 0,
      nextUrl: currentUrl || null,
    };
  }
}
