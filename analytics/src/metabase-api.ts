import {
  buildMetabasePlan,
  buildNativeQuestionPayload,
  dashboardManagedDescription,
  questionManagedDescription,
  type MetabaseExistingItem,
  type MetabaseSetupPlan,
} from "./metabase-setup.js";

type JsonRecord = Record<string, unknown>;
type MetabaseApiOptions = {
  baseUrl: string;
  apiKey: string;
  fetcher?: typeof fetch;
};

function asArray(value: unknown, label: string): JsonRecord[] {
  if (!Array.isArray(value)) {
    throw new Error(`Metabase returned an invalid ${label} response`);
  }
  return value.map((item) => {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      throw new Error(`Metabase returned an invalid ${label} item`);
    }
    return item as JsonRecord;
  });
}

export class MetabaseApi {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly fetcher: typeof fetch;

  constructor(options: MetabaseApiOptions) {
    let parsed: URL;
    const urlParts = /^(https?):\/\/([^/?#]+)(?:\/[^?#]*)?$/i.exec(
      options.baseUrl,
    );
    try {
      if (!urlParts || options.baseUrl.trim() !== options.baseUrl) {
        throw new Error("invalid URL");
      }
      parsed = new URL(options.baseUrl);
    } catch {
      throw new Error(
        "METABASE_URL must be an HTTP(S) URL on an allowed loopback address",
      );
    }
    if (
      !["http:", "https:"].includes(parsed.protocol) ||
      !["127.0.0.1", "[::1]"].includes(parsed.hostname) ||
      !/^(?:127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/.test(urlParts[2]!) ||
      parsed.username !== "" ||
      parsed.password !== "" ||
      parsed.search !== "" ||
      parsed.hash !== ""
    ) {
      throw new Error(
        "METABASE_URL must be an HTTP(S) URL on an allowed loopback address",
      );
    }
    let normalizedUrl = parsed.href;
    while (normalizedUrl.endsWith("/")) {
      normalizedUrl = normalizedUrl.slice(0, -1);
    }
    this.baseUrl = normalizedUrl;
    this.apiKey = options.apiKey;
    this.fetcher = options.fetcher ?? fetch;
  }

  async request(
    path: string,
    method = "GET",
    body?: unknown,
  ): Promise<JsonRecord> {
    const response = await this.fetcher(`${this.baseUrl}${path}`, {
      method,
      headers: {
        "X-API-Key": this.apiKey,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(15_000),
      redirect: "error",
    });
    if (!response.ok) {
      throw new Error(
        `Metabase API ${method} ${path} failed (${response.status})`,
      );
    }
    if (response.status === 204) return {};
    const value: unknown = await response.json();
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw new Error(`Metabase returned an invalid response for ${path}`);
    }
    return value as JsonRecord;
  }

  async list(path: string): Promise<JsonRecord[]> {
    const response = await this.fetcher(`${this.baseUrl}${path}`, {
      headers: { "X-API-Key": this.apiKey },
      signal: AbortSignal.timeout(15_000),
      redirect: "error",
    });
    if (!response.ok) {
      throw new Error(`Metabase API GET ${path} failed (${response.status})`);
    }
    const responseValue: unknown = await response.json();
    let value = responseValue;
    const envelope =
      typeof responseValue === "object" &&
      responseValue !== null &&
      !Array.isArray(responseValue)
        ? (responseValue as JsonRecord)
        : undefined;
    if (
      envelope &&
      Array.isArray(envelope["data"]) &&
      typeof envelope["total"] === "number"
    ) {
      const data = envelope["data"];
      if (data.length !== envelope["total"]) {
        throw new Error(
          `Metabase returned a partial list response for ${path} (${data.length}/${envelope["total"]})`,
        );
      }
      value = data;
    }
    if (!Array.isArray(value)) {
      const keys =
        typeof responseValue === "object" && responseValue !== null
          ? Object.keys(responseValue)
              .sort((left, right) => left.localeCompare(right, "en"))
              .join(", ")
          : typeof responseValue;
      throw new Error(
        `Metabase returned an invalid ${path} response (keys: ${keys})`,
      );
    }
    return asArray(value, path);
  }
}

export async function verifyMetabaseAuthentication(
  api: MetabaseApi,
): Promise<void> {
  const currentUser = await api.request("/api/user/current");
  numericId(currentUser.id, "authenticated user");
}

function numericId(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new Error(`Metabase returned an invalid ${label} id`);
  }
  return value;
}

function managedItems(
  cards: JsonRecord[],
  dashboards: JsonRecord[],
): MetabaseExistingItem[] {
  return [
    ...cards.map((card) => ({
      id: numericId(card.id, "card"),
      name: typeof card.name === "string" ? card.name : "",
      type: "card" as const,
      entity_id: typeof card.entity_id === "string" ? card.entity_id : null,
      description:
        typeof card.description === "string" ? card.description : null,
    })),
    ...dashboards.map((dashboard) => ({
      id: numericId(dashboard.id, "dashboard"),
      name: typeof dashboard.name === "string" ? dashboard.name : "",
      type: "dashboard" as const,
      description:
        typeof dashboard.description === "string"
          ? dashboard.description
          : null,
    })),
  ];
}

async function hydrateManagedCardIdentity(
  api: MetabaseApi,
  cards: JsonRecord[],
): Promise<JsonRecord[]> {
  const managedNames = new Set(
    buildMetabasePlan([]).cards.map(({ name }) => name),
  );
  return Promise.all(
    cards.map(async (card) => {
      if (!managedNames.has(typeof card.name === "string" ? card.name : "")) {
        return card;
      }
      const detail = await api.request(
        `/api/card/${numericId(card.id, "card")}`,
      );
      return { ...card, ...detail };
    }),
  );
}

function fieldIdsFromMetadata(metadata: JsonRecord): Map<string, number> {
  const result = new Map<string, number>();
  const physicalFieldAliases: Record<string, string> = {
    "repositories.name": "repository.name",
    "pull_requests.number": "pull_request.number",
    "finding_candidates.severity": "candidate.severity",
    "finding_candidates.category": "candidate.category",
    "finding_candidates.effort": "candidate.effort",
  };
  const tables = asArray(metadata.tables, "database metadata");
  for (const table of tables) {
    if (typeof table.name !== "string") continue;
    for (const field of asArray(table.fields, "table fields")) {
      if (typeof field.name !== "string") continue;
      const id = field.id;
      if (typeof id === "number" && Number.isInteger(id) && id > 0) {
        const physicalName = `${table.name}.${field.name}`;
        result.set(physicalName, id);
        const alias = physicalFieldAliases[physicalName];
        if (alias) result.set(alias, id);
      }
    }
  }
  return result;
}

async function findAnalyticsDatabase(
  api: MetabaseApi,
  databaseName: string,
): Promise<{
  id: number;
  fieldIds: Map<string, number>;
}> {
  const databases = await api.list("/api/database");
  const database = databases.find((item) => item.name === databaseName);
  if (!database) {
    const availableNames = databases
      .map((item) =>
        typeof item.name === "string"
          ? item.name.replace(/[\u0000-\u001f\u007f]/g, " ")
          : "(unnamed)",
      )
      .join(", ");
    throw new Error(
      `Metabase database "${databaseName}" is not configured; available database names: ${availableNames || "(none)"}`,
    );
  }
  const id = numericId(database.id, "database");
  const metadata = await api.request(`/api/database/${id}/metadata`);
  return { id, fieldIds: fieldIdsFromMetadata(metadata) };
}

export async function loadMetabaseSetupPlan(api: MetabaseApi): Promise<{
  plan: MetabaseSetupPlan;
  cards: JsonRecord[];
  dashboards: JsonRecord[];
}> {
  const [listedCards, dashboards] = await Promise.all([
    api.list("/api/card?f=all"),
    api.list("/api/dashboard?f=all"),
  ]);
  const cards = await hydrateManagedCardIdentity(api, listedCards);
  return {
    plan: buildMetabasePlan(managedItems(cards, dashboards)),
    cards,
    dashboards,
  };
}

export async function readMetabaseInventory(api: MetabaseApi): Promise<{
  cards: Array<{
    id: number;
    name: string;
    ownership: "managed" | "owner";
  }>;
  dashboards: Array<{
    id: number;
    name: string;
    ownership: "managed" | "owner";
  }>;
}> {
  const [listedCards, dashboards] = await Promise.all([
    api.list("/api/card?f=all"),
    api.list("/api/dashboard?f=all"),
  ]);
  const cards = await hydrateManagedCardIdentity(api, listedCards);
  const manifest = buildMetabasePlan([]);
  const managedCardIds = new Set(
    manifest.cards.map(({ entityId }) => entityId),
  );
  const managedCardMarkers = new Set(
    manifest.cards.map(({ entityId }) => questionManagedDescription(entityId)),
  );
  const managedDashboardMarkers = new Set(
    manifest.dashboards.map(({ entityId }) =>
      dashboardManagedDescription(entityId),
    ),
  );
  return {
    cards: cards.map((card) => ({
      id: numericId(card.id, "card"),
      name: typeof card.name === "string" ? card.name : "(unnamed)",
      ownership:
        typeof card.entity_id === "string" && managedCardIds.has(card.entity_id)
          ? "managed"
          : typeof card.description === "string" &&
              managedCardMarkers.has(card.description)
            ? "managed"
            : "owner",
    })),
    dashboards: dashboards.map((dashboard) => ({
      id: numericId(dashboard.id, "dashboard"),
      name: typeof dashboard.name === "string" ? dashboard.name : "(unnamed)",
      ownership:
        typeof dashboard.description === "string" &&
        managedDashboardMarkers.has(dashboard.description)
          ? "managed"
          : "owner",
    })),
  };
}

function dashboardParameters(plan: MetabaseSetupPlan, dashboardName: string) {
  const dashboard = plan.dashboards.find(({ name }) => name === dashboardName)!;
  const parameterNames = [
    ...new Set(
      dashboard.cards.flatMap((card) =>
        card.parameters.map(({ name }) => name),
      ),
    ),
  ];
  return parameterNames.map((name) => {
    const parameter = dashboard.cards
      .flatMap((card) => card.parameters)
      .find((item) => item.name === name)!;
    return {
      id: name,
      name: name.replaceAll("_", " "),
      slug: name,
      type: parameter.field.endsWith(".number") ? "number" : "category",
      target: ["dimension", ["template-tag", name]],
    };
  });
}

export async function applyMetabaseSetup(
  api: MetabaseApi,
  options: { databaseName?: string } = {},
): Promise<MetabaseSetupPlan> {
  const { plan, cards, dashboards } = await loadMetabaseSetupPlan(api);
  const { id: databaseId, fieldIds } = await findAnalyticsDatabase(
    api,
    options.databaseName ?? "graft_analytics",
  );
  const cardPayloads = await Promise.all(
    plan.cards.map((card) =>
      buildNativeQuestionPayload(card, { databaseId, fieldIds }),
    ),
  );
  const appliedCardIds = new Map<string, number>();

  for (const [index, card] of plan.cards.entries()) {
    const payload = cardPayloads[index]!;
    const current =
      card.existingId === undefined
        ? undefined
        : cards.find((savedCard) => savedCard.id === card.existingId);
    const saved = current
      ? await api.request(
          `/api/card/${numericId(current.id, "card")}`,
          "PUT",
          payload,
        )
      : await api.request("/api/card", "POST", payload);
    const id = numericId(saved.id ?? current?.id, "card");
    appliedCardIds.set(card.name, id);
  }

  for (const dashboardPlan of plan.dashboards) {
    const current =
      dashboardPlan.existingId === undefined
        ? undefined
        : dashboards.find(
            (dashboard) => dashboard.id === dashboardPlan.existingId,
          );
    const description = dashboardManagedDescription(dashboardPlan.entityId);
    const parameters = dashboardParameters(plan, dashboardPlan.name);
    const dashboard = current
      ? await api.request(
          `/api/dashboard/${numericId(current.id, "dashboard")}`,
          "PUT",
          {
            name: dashboardPlan.name,
            description,
            parameters,
          },
        )
      : await api.request("/api/dashboard", "POST", {
          name: dashboardPlan.name,
          description,
          parameters,
        });
    const dashboardId = numericId(dashboard.id ?? current?.id, "dashboard");
    const detail = await api.request(`/api/dashboard/${dashboardId}`);
    const currentDashcards = Array.isArray(detail.dashcards)
      ? (detail.dashcards as JsonRecord[])
      : [];
    const managedCardIds = new Set(
      cards
        .filter((savedCard) =>
          plan.cards.some(
            (card) =>
              savedCard.name === card.name &&
              (savedCard.entity_id === card.entityId ||
                savedCard.description ===
                  questionManagedDescription(card.entityId)),
          ),
        )
        .map((savedCard) => savedCard.id),
    );
    let row = currentDashcards.reduce(
      (highest, item) =>
        typeof item.row === "number" && typeof item.size_y === "number"
          ? Math.max(highest, item.row + item.size_y)
          : highest,
      0,
    );
    const existingManagedDashcards = new Map<number, JsonRecord>();
    const ownerDashcards: JsonRecord[] = [];
    for (const dashcard of currentDashcards) {
      const cardId = dashcard.card_id;
      if (
        typeof cardId === "number" &&
        managedCardIds.has(cardId) &&
        !existingManagedDashcards.has(cardId)
      ) {
        existingManagedDashcards.set(cardId, dashcard);
      } else if (typeof cardId !== "number" || !managedCardIds.has(cardId)) {
        ownerDashcards.push(dashcard);
      }
    }
    const managedDashcards: JsonRecord[] = [];
    for (const [index, card] of dashboardPlan.cards.entries()) {
      const cardId = appliedCardIds.get(card.name)!;
      const existingDashcard = existingManagedDashcards.get(cardId);
      managedDashcards.push({
        ...(existingDashcard ?? {
          id: -(index + 1),
          card_id: cardId,
          row,
          col: 0,
          size_x: 18,
          size_y: 6,
        }),
        parameter_mappings: card.parameters.map((parameter) => ({
          parameter_id: parameter.name,
          card_id: cardId,
          target: ["dimension", ["template-tag", parameter.name]],
        })),
      });
      if (!existingDashcard) row += 6;
    }
    const dashcards = [...ownerDashcards, ...managedDashcards];
    if (JSON.stringify(currentDashcards) !== JSON.stringify(dashcards)) {
      await api.request(`/api/dashboard/${dashboardId}`, "PUT", {
        ...detail,
        description,
        parameters,
        dashcards,
      });
    }
  }
  return plan;
}
