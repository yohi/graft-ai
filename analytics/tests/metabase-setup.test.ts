import assert from "node:assert/strict";
import test from "node:test";
import {
  buildMetabasePlan,
  buildNativeQuestionPayload,
  dashboardManagedDescription,
  questionManagedDescription,
} from "../src/metabase-setup.js";

test("builds stable managed cards and dashboards without claiming owner assets", () => {
  const plan = buildMetabasePlan([]);

  assert.equal(plan.cards.length, 8);
  assert.deepEqual(
    plan.cards.map(({ name }) => name),
    [
      "Development Overview",
      "Provider Collection Status",
      "Findings by Repository",
      "Findings by Pull Request",
      "Findings by Classification",
      "Finding Details",
      "Codex Usage Windows",
      "CodeRabbit Usage and Credits",
    ],
  );
  assert.deepEqual(
    plan.dashboards.map(({ name, cards }) => ({
      name,
      cards: cards.map(({ name: cardName }) => cardName),
    })),
    [
      {
        name: "Development Overview",
        cards: ["Development Overview", "Provider Collection Status"],
      },
      {
        name: "CodeRabbit Review Analysis (graft-ai)",
        cards: [
          "Findings by Repository",
          "Findings by Pull Request",
          "Findings by Classification",
          "Finding Details",
        ],
      },
      {
        name: "Subscription Usage",
        cards: ["Codex Usage Windows", "CodeRabbit Usage and Credits"],
      },
    ],
  );
  assert.ok(plan.cards.every(({ entityId }) => entityId.length === 21));
  assert.ok(plan.dashboards.every(({ entityId }) => entityId.length === 21));
  assert.ok(
    plan.cards
      .find(({ name }) => name === "Findings by Classification")
      ?.parameters.some(({ name }) => name === "severity_filter"),
  );
});

test("refuses to adopt owner-created cards or dashboards with matching names", () => {
  assert.throws(
    () =>
      buildMetabasePlan([
        {
          id: 7,
          name: "Development Overview",
          type: "card",
          entity_id: null,
        },
      ]),
    /unmanaged Metabase card named "Development Overview"/,
  );
  assert.throws(
    () =>
      buildMetabasePlan([
        {
          id: 8,
          name: "Subscription Usage",
          type: "dashboard",
          entity_id: null,
        },
      ]),
    /unmanaged Metabase dashboard named "Subscription Usage"/,
  );
});

test("keeps the existing owner review dashboard and uses a distinct managed name", () => {
  const plan = buildMetabasePlan([
    {
      id: 2,
      name: "CodeRabbit Review Analysis",
      type: "dashboard",
      description: null,
    },
  ]);

  assert.deepEqual(
    plan.dashboards.map(({ name }) => name),
    [
      "Development Overview",
      "CodeRabbit Review Analysis (graft-ai)",
      "Subscription Usage",
    ],
  );
  assert.ok(plan.dashboards.every(({ action }) => action === "create"));
});

test("recognizes only explicitly marked managed dashboards for future updates", () => {
  const initial = buildMetabasePlan([]);
  const dashboard = initial.dashboards[0]!;
  const plan = buildMetabasePlan([
    {
      id: 77,
      name: dashboard.name,
      type: "dashboard",
      description: dashboardManagedDescription(dashboard.entityId),
    },
  ]);

  assert.equal(plan.dashboards[0]?.action, "update");
  assert.equal(plan.dashboards[0]?.existingId, 77);
});

test("plans updates only for previously managed entity ids", () => {
  const initial = buildMetabasePlan([]);
  const existing = [
    {
      id: 41,
      name: "Development Overview",
      type: "card" as const,
      entity_id: initial.cards[0]!.entityId,
    },
  ];
  const plan = buildMetabasePlan(existing);

  assert.equal(plan.cards[0]!.action, "update");
  assert.equal(plan.cards[0]!.existingId, 41);
  assert.equal(plan.cards[1]!.action, "create");
});

test("recognizes setup-owned Questions from their exact management marker", () => {
  const initial = buildMetabasePlan([]);
  const card = initial.cards[0]!;
  const plan = buildMetabasePlan([
    {
      id: 41,
      name: card.name,
      type: "card",
      description: questionManagedDescription(card.entityId),
    },
  ]);
  assert.equal(plan.cards[0]?.action, "update");
  assert.equal(plan.cards[0]?.existingId, 41);
});

test("does not confuse duplicate setup-owned Questions with owner collisions", () => {
  const card = buildMetabasePlan([]).cards[0]!;
  const managedDescription = questionManagedDescription(card.entityId);
  const plan = buildMetabasePlan([
    {
      id: 41,
      name: card.name,
      type: "card",
      description: managedDescription,
    },
    {
      id: 49,
      name: card.name,
      type: "card",
      description: managedDescription,
    },
  ]);
  assert.equal(plan.cards[0]?.action, "update");
  assert.equal(plan.cards[0]?.existingId, 41);
});

test("refuses ambiguous duplicate names even when a managed copy also exists", () => {
  const initial = buildMetabasePlan([]);
  assert.throws(
    () =>
      buildMetabasePlan([
        {
          id: 41,
          name: "Development Overview",
          type: "card",
          entity_id: initial.cards[0]!.entityId,
        },
        {
          id: 42,
          name: "Development Overview",
          type: "card",
          entity_id: "owner-created",
        },
      ]),
    /unmanaged Metabase card named "Development Overview"/,
  );
});

test("builds Field Filter SQL metadata from its declared table alias and field", async () => {
  const plan = buildMetabasePlan([]);
  const card = plan.cards.find(
    ({ name }) => name === "Findings by Classification",
  )!;
  const payload = await buildNativeQuestionPayload(card, {
    databaseId: 9,
    fieldIds: new Map([
      ["repository.name", 101],
      ["pull_request.number", 102],
      ["candidate.severity", 103],
      ["candidate.category", 104],
      ["candidate.effort", 105],
    ]),
  });

  assert.equal(payload.entity_id, card.entityId);
  assert.equal(payload.dataset_query.database, 9);
  assert.equal(payload.dataset_query.type, "native");
  assert.deepEqual(
    Object.keys(payload.dataset_query.native["template-tags"] as object),
    [
      "repository_filter",
      "pull_request_filter",
      "severity_filter",
      "category_filter",
      "effort_filter",
    ],
  );
  const tags = payload.dataset_query.native["template-tags"] as Record<
    string,
    { dimension: unknown[]; alias?: string }
  >;
  assert.deepEqual(tags.repository_filter?.dimension, ["field", 101]);
  assert.deepEqual(
    Object.fromEntries(
      Object.entries(tags).map(([name, tag]) => [name, tag.alias]),
    ),
    {
      repository_filter: "repository.name",
      pull_request_filter: "pull_request.number",
      severity_filter: "candidate.severity",
      category_filter: "candidate.category",
      effort_filter: "candidate.effort",
    },
  );
});

test("rejects unresolved SQL Field Filter targets before creating API payloads", async () => {
  const card = buildMetabasePlan([]).cards.find(
    ({ name }) => name === "Findings by Repository",
  )!;
  await assert.rejects(
    buildNativeQuestionPayload(card, {
      databaseId: 9,
      fieldIds: new Map(),
    }),
    /could not resolve Field Filter field "repository\.name"/,
  );
});
