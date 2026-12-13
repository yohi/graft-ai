import assert from "node:assert/strict";
import test from "node:test";
import { GitHubApiError, GitHubClient } from "../src/github-client.js";

test("follows REST Link pagination and reports a finite checkpoint", async () => {
  const calls: string[] = [];
  const client = new GitHubClient("synthetic-token", async (input) => {
    const url = String(input);
    calls.push(url);
    if (url.endsWith("page=1")) {
      return new Response(JSON.stringify([{ id: 1 }]), {
        headers: {
          Link: '<https://api.github.com/items?per_page=100&page=2>; rel="next"',
        },
      });
    }
    return new Response(JSON.stringify([{ id: 2 }]));
  });
  const result = await client.paginate<{ id: number }>(
    "https://api.github.com/items?per_page=100&page=1",
  );
  assert.deepEqual(
    result.items.map((item) => item.id),
    [1, 2],
  );
  assert.equal(result.complete, true);
  assert.equal(calls.length, 2);
});

test("follows a Link header with an unquoted next relation", async () => {
  const calls: string[] = [];
  const client = new GitHubClient("synthetic-token", async (input) => {
    const url = String(input);
    calls.push(url);
    return new Response(JSON.stringify([]), {
      headers:
        calls.length === 1
          ? {
              Link: "<https://api.github.com/items?page=2>; rel=next, <https://api.github.com/items?page=1>; rel=prev",
            }
          : {},
    });
  });

  const result = await client.paginate("https://api.github.com/items?page=1");

  assert.equal(result.complete, true);
  assert.equal(calls.length, 2);
  assert.equal(calls[1], "https://api.github.com/items?page=2");
});

test("returns a resume URL when the endpoint page limit is reached", async () => {
  const client = new GitHubClient("synthetic-token", async (input) => {
    const page = new URL(String(input)).searchParams.get("page");
    return new Response(JSON.stringify([{ id: Number(page) }]), {
      headers: {
        Link: `<https://api.github.com/items?page=${Number(page) + 1}>; rel="next"`,
      },
    });
  });
  const result = await client.paginate<{ id: number }>(
    "https://api.github.com/items?page=1",
    { maxPages: 2 },
  );
  assert.deepEqual(
    result.items.map((item) => item.id),
    [1, 2],
  );
  assert.equal(result.complete, false);
  assert.equal(result.nextUrl, "https://api.github.com/items?page=3");
});

test("distinguishes authentication, permission, rate-limit, and timeout failures", async () => {
  const clientFor = (response: Response) =>
    new GitHubClient("synthetic-token", async () => response);
  await assert.rejects(
    clientFor(new Response(null, { status: 401 })).getJson(
      "/repos/yohi/graft-ai",
    ),
    {
      kind: "auth",
    },
  );
  await assert.rejects(
    clientFor(new Response(null, { status: 403 })).getJson(
      "/repos/yohi/graft-ai",
    ),
    {
      kind: "forbidden",
    },
  );
  await assert.rejects(
    clientFor(new Response(null, { status: 429 })).getJson(
      "/repos/yohi/graft-ai",
    ),
    { kind: "rate_limit" },
  );
  const timedOut = new GitHubClient("synthetic-token", async () => {
    throw new DOMException("timed out", "TimeoutError");
  });
  await assert.rejects(timedOut.getJson("/repos/yohi/graft-ai"), {
    kind: "timeout",
  });
});

test("rejects pagination links outside the GitHub API origin", async () => {
  const client = new GitHubClient(
    "synthetic-token",
    async () =>
      new Response("[]", {
        headers: { Link: '<https://attacker.invalid/collect>; rel="next"' },
      }),
  );
  await assert.rejects(
    client.paginate("https://api.github.com/items"),
    (error: unknown) => {
      assert.ok(error instanceof GitHubApiError);
      assert.equal(error.kind, "schema");
      return true;
    },
  );
});
