import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const QUESTIONS_DIRECTORY = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../metabase/questions",
);
const FILTER_FIELDS: Record<string, string> = {
  repository_filter: "repository.name",
  pull_request_filter: "pull_request.number",
  severity_filter: "candidate.severity",
  category_filter: "candidate.category",
  effort_filter: "candidate.effort",
};
const DASHBOARD_MARKER_PREFIX = "graft-ai-managed-dashboard:";
const QUESTION_MARKER_PREFIX = "graft-ai-managed-question:";

const questionDefinitions = [
  ["Development Overview", "development_overview.sql", []],
  ["Provider Collection Status", "provider_collection_status.sql", []],
  [
    "Findings by Repository",
    "review_findings_by_repository.sql",
    ["repository_filter"],
  ],
  [
    "Findings by Pull Request",
    "review_findings_by_pull_request.sql",
    ["repository_filter", "pull_request_filter"],
  ],
  [
    "Findings by Classification",
    "review_findings_by_classification.sql",
    [
      "repository_filter",
      "pull_request_filter",
      "severity_filter",
      "category_filter",
      "effort_filter",
    ],
  ],
  [
    "Finding Details",
    "review_finding_details.sql",
    ["repository_filter", "pull_request_filter"],
  ],
  ["Codex Usage Windows", "codex_usage_windows.sql", []],
  ["CodeRabbit Usage and Credits", "coderabbit_usage_credits.sql", []],
] as const;

const dashboardDefinitions = [
  [
    "Development Overview",
    ["Development Overview", "Provider Collection Status"],
  ],
  [
    "CodeRabbit Review Analysis (graft-ai)",
    [
      "Findings by Repository",
      "Findings by Pull Request",
      "Findings by Classification",
      "Finding Details",
    ],
  ],
  [
    "Subscription Usage",
    ["Codex Usage Windows", "CodeRabbit Usage and Credits"],
  ],
] as const;

export type MetabaseExistingItem = {
  id: number;
  name: string;
  type: "card" | "dashboard";
  entity_id?: string | null;
  description?: string | null;
};

export type MetabaseCardPlan = {
  name: string;
  sql: string;
  entityId: string;
  parameters: Array<{ name: string; field: string }>;
  action: "create" | "update" | "unchanged";
  existingId?: number;
};

export type MetabaseDashboardPlan = {
  name: string;
  entityId: string;
  cards: MetabaseCardPlan[];
  action: "create" | "update" | "unchanged";
  existingId?: number;
};

export type MetabaseSetupPlan = {
  cards: MetabaseCardPlan[];
  dashboards: MetabaseDashboardPlan[];
};

export type NativeQuestionPayload = {
  name: string;
  entity_id: string;
  description: string;
  display: "table";
  visualization_settings: Record<string, never>;
  parameters: Array<{
    id: string;
    type: "category" | "number";
    name: string;
    slug: string;
    target: ["dimension", ["template-tag", string]];
  }>;
  dataset_query: {
    database: number;
    type: "native";
    native: {
      query: string;
      "template-tags": Record<
        string,
        {
          id: string;
          name: string;
          "display-name": string;
          type: "dimension";
          dimension: ["field", number];
          alias: string;
          "widget-type": "category" | "number";
        }
      >;
    };
  };
};

function stableEntityId(type: string, name: string): string {
  return createHash("sha256")
    .update(`graft-ai:${type}:${name}`)
    .digest("base64url")
    .slice(0, 21);
}

export function questionManagedDescription(entityId: string): string {
  return `${QUESTION_MARKER_PREFIX}${entityId}`;
}

function planItem(
  type: MetabaseExistingItem["type"],
  name: string,
  entityId: string,
  existingItems: MetabaseExistingItem[],
): { action: MetabaseCardPlan["action"]; existingId?: number } {
  const owned = existingItems.find(
    (item) => item.type === type && item.entity_id === entityId,
  );
  const unmanagedNameCollision = existingItems.some(
    (item) =>
      item.type === type && item.name === name && item.entity_id !== entityId,
  );
  if (unmanagedNameCollision) {
    throw new Error(`unmanaged Metabase ${type} named "${name}"`);
  }
  if (owned) {
    return {
      action: "update",
      existingId: owned.id,
    };
  }
  return { action: "create" };
}

export function buildMetabasePlan(
  existingItems: MetabaseExistingItem[],
): MetabaseSetupPlan {
  const cards: MetabaseCardPlan[] = questionDefinitions.map(
    ([name, filename, parameterNames]) => {
      const entityId = stableEntityId("question", name);
      const managedItems = existingItems.map((item) =>
        item.type === "card" &&
        item.description === questionManagedDescription(entityId)
          ? { ...item, entity_id: entityId }
          : item,
      );
      const itemPlan = planItem("card", name, entityId, managedItems);
      return {
        name,
        sql: join(QUESTIONS_DIRECTORY, basename(filename)),
        entityId,
        parameters: parameterNames.map((parameterName) => ({
          name: parameterName,
          field: FILTER_FIELDS[parameterName],
        })),
        ...itemPlan,
      };
    },
  );
  const cardsByName = new Map(cards.map((card) => [card.name, card]));
  const dashboards = dashboardDefinitions.map(([name, cardNames]) => {
    const entityId = stableEntityId("dashboard", name);
    const marker = `${DASHBOARD_MARKER_PREFIX}${entityId}`;
    const managedItems = existingItems.map((item) =>
      item.type === "dashboard" && item.description === marker
        ? { ...item, entity_id: entityId }
        : item,
    );
    return {
      name,
      entityId,
      cards: cardNames.map((cardName) => cardsByName.get(cardName)!),
      ...planItem("dashboard", name, entityId, managedItems),
    };
  });
  return { cards, dashboards };
}

export function dashboardManagedDescription(entityId: string): string {
  return `${DASHBOARD_MARKER_PREFIX}${entityId}`;
}

export function readMetabaseQuestionSql(
  card: MetabaseCardPlan,
): Promise<string> {
  return readFile(card.sql, "utf8");
}

export async function buildNativeQuestionPayload(
  card: MetabaseCardPlan,
  options: { databaseId: number; fieldIds: Map<string, number> },
): Promise<NativeQuestionPayload> {
  const templateTags: NativeQuestionPayload["dataset_query"]["native"]["template-tags"] =
    {};
  const parameters: NativeQuestionPayload["parameters"] = [];
  for (const parameter of card.parameters) {
    const fieldId = options.fieldIds.get(parameter.field);
    if (!fieldId) {
      throw new Error(
        `could not resolve Field Filter field "${parameter.field}"`,
      );
    }
    const parameterType = parameter.field.endsWith(".number")
      ? "number"
      : "category";
    templateTags[parameter.name] = {
      id: parameter.name,
      name: parameter.name,
      "display-name": parameter.name.replaceAll("_", " "),
      type: "dimension",
      dimension: ["field", fieldId],
      alias: parameter.field,
      "widget-type": parameterType,
    };
    parameters.push({
      id: parameter.name,
      type: parameterType,
      name: parameter.name.replaceAll("_", " "),
      slug: parameter.name,
      target: ["dimension", ["template-tag", parameter.name]],
    });
  }
  return {
    name: card.name,
    entity_id: card.entityId,
    description: questionManagedDescription(card.entityId),
    display: "table",
    visualization_settings: {},
    parameters,
    dataset_query: {
      database: options.databaseId,
      type: "native",
      native: {
        query: await readMetabaseQuestionSql(card),
        "template-tags": templateTags,
      },
    },
  };
}
