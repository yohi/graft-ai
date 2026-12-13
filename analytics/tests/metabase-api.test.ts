import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  applyMetabaseSetup,
  loadMetabaseSetupPlan,
  readMetabaseInventory,
  MetabaseApi,
  verifyMetabaseAuthentication,
} from "../src/metabase-api.js";
import {
  buildMetabasePlan,
  dashboardManagedDescription,
} from "../src/metabase-setup.js";

test("sends Metabase API keys only as an authentication header", async () => {
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  const api = new MetabaseApi({
    baseUrl: "http://127.0.0.1:3001/",
    apiKey: "private-test-key",
    fetcher: async (input, init) => {
      requests.push({ url: String(input), init });
      return new Response(JSON.stringify({ id: 1 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });

  await api.request("/api/card", "POST", { name: "Example" });
  assert.equal(requests[0]?.url, "http://127.0.0.1:3001/api/card");
  assert.equal(
    new Headers(requests[0]?.init?.headers).get("X-API-Key"),
    "private-test-key",
  );
  assert.equal(requests[0]?.init?.body, JSON.stringify({ name: "Example" }));
  assert.equal(requests[0]?.url.includes("private-test-key"), false);
  assert.equal(
    String(requests[0]?.init?.body).includes("private-test-key"),
    false,
  );
  assert.equal(requests[0]?.init?.redirect, "error");
});

test("uses the default IPv4 loopback URL and accepts IPv6 loopback URLs", async () => {
  for (const baseUrl of [
    "http://127.0.0.1:3001",
    "http://[::1]:3001",
    "https://127.0.0.1:3001",
  ]) {
    let requestCount = 0;
    const api = new MetabaseApi({
      baseUrl,
      apiKey: "private-test-key",
      fetcher: async () => {
        requestCount += 1;
        return Response.json({ id: 1 });
      },
    });

    await api.request("/api/user/current");
    assert.equal(requestCount, 1);
  }
});

test("rejects unsafe Metabase URLs before calling the fetcher", async () => {
  for (const baseUrl of [
    "https://example.com",
    "http://192.168.1.2:3001",
    "http://127.0.0.1.example.com:3001",
    "http://user:password@127.0.0.1:3001",
    "http://127.1:3001",
    "http://2130706433:3001",
    "http://0x7f000001:3001",
    "not a URL",
    "ftp://127.0.0.1:3001",
  ]) {
    let requestCount = 0;
    assert.throws(
      () =>
        new MetabaseApi({
          baseUrl,
          apiKey: "private-test-key",
          fetcher: async () => {
            requestCount += 1;
            return Response.json({ id: 1 });
          },
        }),
      (error: Error) => {
        assert.match(error.message, /METABASE_URL/);
        assert.doesNotMatch(error.message, /private-test-key/);
        return true;
      },
    );
    assert.equal(requestCount, 0);
  }
});

test("does not follow redirects from authenticated request and list calls", async () => {
  const calls: Array<{ url: string; redirect: RequestRedirect | undefined }> =
    [];
  const api = new MetabaseApi({
    baseUrl: "http://127.0.0.1:3001",
    apiKey: "private-test-key",
    fetcher: async (input, init) => {
      calls.push({
        url: String(input),
        redirect: init?.redirect,
      });
      return Response.redirect("https://example.com/collect", 302);
    },
  });

  await assert.rejects(api.request("/api/card"), /Metabase API GET/);
  await assert.rejects(api.list("/api/database"), /Metabase API GET/);
  assert.deepEqual(
    calls.map(({ url, redirect }) => ({ url, redirect })),
    [
      {
        url: "http://127.0.0.1:3001/api/card",
        redirect: "error",
      },
      {
        url: "http://127.0.0.1:3001/api/database",
        redirect: "error",
      },
    ],
  );
});

test("verifies authentication with the loopback current-user endpoint", async () => {
  const requests: string[] = [];
  const api = new MetabaseApi({
    baseUrl: "http://127.0.0.1:3001",
    apiKey: "private-test-key",
    fetcher: async (input, init) => {
      requests.push(`${init?.method ?? "GET"} ${String(input)}`);
      return Response.json({ id: 12, is_active: true });
    },
  });

  await verifyMetabaseAuthentication(api);
  assert.deepEqual(requests, ["GET http://127.0.0.1:3001/api/user/current"]);
});

test("returns only existing item names, ids, and managed ownership markers", async () => {
  const api = new MetabaseApi({
    baseUrl: "http://127.0.0.1:3001",
    apiKey: "private-test-key",
    fetcher: async (input) => {
      const path = new URL(String(input)).pathname;
      if (path === "/api/card") {
        return Response.json([
          {
            id: 3,
            name: "Owner Question",
            entity_id: null,
            dataset_query: { secret: true },
          },
        ]);
      }
      if (path === "/api/dashboard") {
        return Response.json([
          {
            id: 4,
            name: "CodeRabbit Review Analysis",
            description: "Owner dashboard",
          },
        ]);
      }
      throw new Error(`unexpected request ${path}`);
    },
  });

  const inventory = await readMetabaseInventory(api);
  assert.deepEqual(inventory.cards, [
    { id: 3, name: "Owner Question", ownership: "owner" },
  ]);
  assert.deepEqual(inventory.dashboards, [
    {
      id: 4,
      name: "CodeRabbit Review Analysis",
      ownership: "owner",
    },
  ]);
  assert.equal(JSON.stringify(inventory).includes("secret"), false);
});

test("hydrates managed card identity from its detail endpoint when list omits entity_id", async () => {
  const entityId = buildMetabasePlan([]).cards[0]!.entityId;
  const api = new MetabaseApi({
    baseUrl: "http://127.0.0.1:3001",
    apiKey: "test",
    fetcher: async (input) => {
      const path = new URL(String(input)).pathname;
      if (path === "/api/card") {
        return Response.json([{ id: 41, name: "Development Overview" }]);
      }
      if (path === "/api/card/41") {
        return Response.json({
          id: 41,
          name: "Development Overview",
          entity_id: entityId,
        });
      }
      if (path === "/api/dashboard") return Response.json([]);
      throw new Error(`unexpected request ${path}`);
    },
  });

  const { plan } = await loadMetabaseSetupPlan(api);
  assert.equal(plan.cards[0]?.action, "update");
  assert.equal(plan.cards[0]?.existingId, 41);
});

test("hydrates the management marker when a card has a server-generated entity_id", async () => {
  const entityId = buildMetabasePlan([]).cards[0]!.entityId;
  const api = new MetabaseApi({
    baseUrl: "http://127.0.0.1:3001",
    apiKey: "test",
    fetcher: async (input) => {
      const path = new URL(String(input)).pathname;
      if (path === "/api/card") {
        return Response.json([
          {
            id: 41,
            name: "Development Overview",
            entity_id: "server-generated-id",
          },
        ]);
      }
      if (path === "/api/card/41") {
        return Response.json({
          id: 41,
          name: "Development Overview",
          entity_id: "server-generated-id",
          description: `graft-ai-managed-question:${entityId}`,
        });
      }
      if (path === "/api/dashboard") return Response.json([]);
      throw new Error(`unexpected request ${path}`);
    },
  });

  const { plan } = await loadMetabaseSetupPlan(api);
  assert.equal(plan.cards[0]?.action, "update");
  assert.equal(plan.cards[0]?.existingId, 41);
});

test("does not include Metabase error response bodies in thrown errors", async () => {
  const api = new MetabaseApi({
    baseUrl: "http://127.0.0.1:3001",
    apiKey: "private-test-key",
    fetcher: async () =>
      new Response("sensitive server response", { status: 403 }),
  });

  await assert.rejects(api.request("/api/card"), (error: Error) => {
    assert.match(error.message, /failed \(403\)/);
    assert.doesNotMatch(error.message, /sensitive|private-test-key/);
    return true;
  });
});

test("diagnoses malformed list response shapes without exposing response values", async () => {
  const api = new MetabaseApi({
    baseUrl: "http://127.0.0.1:3001",
    apiKey: "test",
    fetcher: async () =>
      Response.json({ data: [], credential: "must-not-be-printed" }),
  });

  await assert.rejects(api.list("/api/database"), (error: Error) => {
    assert.match(error.message, /keys: credential, data/);
    assert.doesNotMatch(error.message, /must-not-be-printed/);
    return true;
  });
});

test("sorts malformed response keys using a fixed English locale", async () => {
  const response = { Zebra: true, alpha: true, beta: true };
  const api = new MetabaseApi({
    baseUrl: "http://127.0.0.1:3001",
    apiKey: "test",
    fetcher: async () => Response.json(response),
  });
  const source = await readFile(
    new URL("../src/metabase-api.ts", import.meta.url),
    "utf8",
  );

  assert.match(source, /\.localeCompare\(right, "en"\)/);
  await assert.rejects(api.list("/api/database"), /keys: alpha, beta, Zebra/);
});

test("normalizes trailing slashes without a backtracking-prone regular expression", async () => {
  const source = await readFile(
    new URL("../src/metabase-api.ts", import.meta.url),
    "utf8",
  );

  assert.equal(source.includes("replace(/\\/+$/,"), false);
});

test("unwraps a complete Metabase data/total list response and rejects partial pages", async () => {
  const api = new MetabaseApi({
    baseUrl: "http://127.0.0.1:3001",
    apiKey: "test",
    fetcher: async () => Response.json({ data: [{ id: 9 }], total: 1 }),
  });
  assert.deepEqual(await api.list("/api/database"), [{ id: 9 }]);

  const partialApi = new MetabaseApi({
    baseUrl: "http://127.0.0.1:3001",
    apiKey: "test",
    fetcher: async () => Response.json({ data: [{ id: 9 }], total: 2 }),
  });
  await assert.rejects(
    partialApi.list("/api/database"),
    /partial list response/,
  );
});

test("preflights all existing content and refuses owner-name collisions before writes", async () => {
  const writes: string[] = [];
  const api = new MetabaseApi({
    baseUrl: "http://127.0.0.1:3001",
    apiKey: "test",
    fetcher: async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/card") {
        return Response.json([
          { id: 11, name: "Development Overview", entity_id: "owner-card" },
        ]);
      }
      if (url.pathname === "/api/dashboard") return Response.json([]);
      if (init?.method && init.method !== "GET") writes.push(init.method);
      return Response.json({});
    },
  });

  await assert.rejects(loadMetabaseSetupPlan(api), /unmanaged Metabase card/);
  await assert.rejects(applyMetabaseSetup(api), /unmanaged Metabase card/);
  assert.deepEqual(writes, []);
});

test("applies managed native Questions using database metadata and creates dashboards", async () => {
  const managedCardEntityId = buildMetabasePlan([]).cards[0]!.entityId;
  const managedDashboard = buildMetabasePlan([]).dashboards[0]!;
  const requests: Array<{
    path: string;
    method: string;
    body?: Record<string, unknown>;
  }> = [];
  const api = new MetabaseApi({
    baseUrl: "http://127.0.0.1:3001",
    apiKey: "test",
    fetcher: async (input, init) => {
      const url = new URL(String(input));
      const path = url.pathname;
      const method = init?.method ?? "GET";
      const body =
        typeof init?.body === "string"
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : undefined;
      requests.push({ path, method, body });
      if (path === "/api/card" && method === "GET") {
        return Response.json([
          {
            id: 41,
            name: "Development Overview",
            entity_id: "server-generated-id",
          },
          {
            id: 49,
            name: "Development Overview",
            entity_id: "another-server-generated-id",
          },
        ]);
      }
      if (
        (path === "/api/card/41" || path === "/api/card/49") &&
        method === "GET"
      ) {
        return Response.json({
          id: Number(path.split("/").at(-1)),
          name: "Development Overview",
          entity_id:
            path === "/api/card/41"
              ? "server-generated-id"
              : "another-server-generated-id",
          description: `graft-ai-managed-question:${managedCardEntityId}`,
        });
      }
      if (path === "/api/card/41" && method === "PUT") {
        return Response.json({ id: 41 });
      }
      if (path === "/api/dashboard" && method === "GET") {
        return Response.json([
          {
            id: 103,
            name: managedDashboard.name,
            description: dashboardManagedDescription(managedDashboard.entityId),
          },
        ]);
      }
      if (path === "/api/database") {
        return Response.json([{ id: 9, name: "graft_analytics" }]);
      }
      if (path === "/api/database/9/metadata") {
        return Response.json({
          tables: [
            {
              name: "repositories",
              fields: [{ name: "name", id: 101 }],
            },
            {
              name: "pull_requests",
              fields: [{ name: "number", id: 102 }],
            },
            {
              name: "finding_candidates",
              fields: [
                { name: "severity", id: 103 },
                { name: "category", id: 104 },
                { name: "effort", id: 105 },
              ],
            },
          ],
        });
      }
      if (path === "/api/card" && method === "POST") {
        return Response.json({
          id: requests.filter(
            (request) =>
              request.path === "/api/card" && request.method === "POST",
          ).length,
        });
      }
      if (path === "/api/dashboard" && method === "POST") {
        return Response.json({
          id:
            requests.filter(
              (request) =>
                request.path === "/api/dashboard" && request.method === "POST",
            ).length + 100,
        });
      }
      const dashboardMatch = path.match(/^\/api\/dashboard\/(\d+)$/);
      if (dashboardMatch && method === "GET") {
        if (Number(dashboardMatch[1]) === 103) {
          return Response.json({
            id: 103,
            dashcards: [
              {
                id: 11,
                card_id: 41,
                row: 0,
                col: 0,
                size_x: 18,
                size_y: 6,
              },
              {
                id: 12,
                card_id: 49,
                row: 6,
                col: 0,
                size_x: 18,
                size_y: 6,
              },
              {
                id: 13,
                card_id: 300,
                row: 12,
                col: 0,
                size_x: 18,
                size_y: 6,
              },
            ],
            parameters: [],
          });
        }
        return Response.json({ id: Number(dashboardMatch[1]), dashcards: [] });
      }
      if (dashboardMatch && method === "PUT")
        return Response.json({ id: Number(dashboardMatch[1]) });
      throw new Error(`unexpected mock request: ${method} ${path}`);
    },
  });

  const plan = await applyMetabaseSetup(api);
  assert.equal(plan.cards.length, 8);
  assert.equal(
    requests.filter(
      ({ path, method }) => path === "/api/card" && method === "POST",
    ).length,
    7,
  );
  assert.equal(
    requests.filter(
      ({ path, method }) => path === "/api/card/41" && method === "PUT",
    ).length,
    1,
  );
  assert.equal(
    requests.filter(
      ({ path, method }) => path === "/api/dashboard" && method === "POST",
    ).length,
    2,
  );
  const classification = requests.find(
    ({ path, method, body }) =>
      path === "/api/card" &&
      method === "POST" &&
      body?.name === "Findings by Classification",
  )?.body;
  const datasetQuery = classification?.dataset_query as {
    native: { "template-tags": Record<string, { dimension: unknown[] }> };
  };
  assert.deepEqual(
    datasetQuery.native["template-tags"].repository_filter?.dimension,
    ["field", 101],
  );
  assert.ok(
    requests.some(
      ({ path, method, body }) =>
        /^\/api\/dashboard\/\d+$/.test(path) &&
        method === "PUT" &&
        Array.isArray(body?.dashcards),
    ),
  );
  const reviewDashboardUpdate = requests.find(
    ({ path, method, body }) =>
      /^\/api\/dashboard\/\d+$/.test(path) &&
      method === "PUT" &&
      Array.isArray(body?.dashcards) &&
      Array.isArray(body?.parameters) &&
      (body.parameters as Array<{ id: string }>).some(
        ({ id }) => id === "repository_filter",
      ),
  )?.body;
  assert.ok(reviewDashboardUpdate);
  const reviewDashcards = reviewDashboardUpdate?.dashcards as Array<{
    parameter_mappings: Array<{ parameter_id: string; target: unknown[] }>;
  }>;
  assert.ok(
    reviewDashcards.some((dashcard) =>
      dashcard.parameter_mappings?.some(
        (mapping) =>
          mapping.parameter_id === "repository_filter" &&
          JSON.stringify(mapping.target).includes("template-tag"),
      ),
    ),
  );
  const overviewUpdate = requests.find(
    ({ path, method, body }) =>
      path === "/api/dashboard/103" &&
      method === "PUT" &&
      Array.isArray(body?.dashcards),
  )?.body;
  const overviewDashcards = overviewUpdate?.dashcards as Array<{
    card_id: number;
  }>;
  assert.deepEqual(
    overviewDashcards.map(({ card_id }) => card_id).sort((a, b) => a - b),
    [1, 41, 300],
  );
  assert.equal(
    overviewDashcards.some(({ card_id }) => card_id === 49),
    false,
  );
});

test("resolves every Field Filter before issuing any Metabase writes", async () => {
  const writes: string[] = [];
  const api = new MetabaseApi({
    baseUrl: "http://127.0.0.1:3001",
    apiKey: "test",
    fetcher: async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path === "/api/card" && (!init?.method || init.method === "GET")) {
        return Response.json([]);
      }
      if (
        path === "/api/dashboard" &&
        (!init?.method || init.method === "GET")
      ) {
        return Response.json([]);
      }
      if (path === "/api/database") {
        return Response.json([{ id: 9, name: "graft_analytics" }]);
      }
      if (path === "/api/database/9/metadata") {
        return Response.json({
          tables: [{ name: "repositories", fields: [{ name: "name", id: 1 }] }],
        });
      }
      if (init?.method && init.method !== "GET") writes.push(init.method);
      return Response.json({});
    },
  });

  await assert.rejects(
    applyMetabaseSetup(api),
    /could not resolve Field Filter field/,
  );
  assert.deepEqual(writes, []);
});

test("reports visible database names without disclosing connection details", async () => {
  const api = new MetabaseApi({
    baseUrl: "http://127.0.0.1:3001",
    apiKey: "test",
    fetcher: async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path === "/api/card") return Response.json([]);
      if (path === "/api/dashboard") return Response.json([]);
      if (path === "/api/database") {
        return Response.json({
          data: [{ id: 4, name: "E-commerce Sample Database" }],
          total: 1,
        });
      }
      if (init?.method && init.method !== "GET") {
        throw new Error("writes must not occur in database preflight");
      }
      return Response.json({});
    },
  });
  await assert.rejects(applyMetabaseSetup(api), (error: Error) => {
    assert.match(error.message, /E-commerce Sample Database/);
    assert.doesNotMatch(error.message, /connection|password/i);
    return true;
  });
});
