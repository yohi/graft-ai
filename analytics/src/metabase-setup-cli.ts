import {
  applyMetabaseSetup,
  loadMetabaseSetupPlan,
  readMetabaseInventory,
  MetabaseApi,
  verifyMetabaseAuthentication,
} from "./metabase-api.js";

function createApi(): MetabaseApi {
  const apiKey = process.env["METABASE_API_KEY"];
  if (!apiKey) {
    throw new Error("METABASE_API_KEY is required (value is never printed)");
  }
  return new MetabaseApi({
    baseUrl: process.env["METABASE_URL"] ?? "http://127.0.0.1:3001",
    apiKey,
  });
}

const command = process.argv[2];
try {
  if (
    !["auth", "inventory", "plan", "apply", "status"].includes(command ?? "")
  ) {
    throw new Error(
      "supported Metabase operations are auth, inventory, plan, apply, and status",
    );
  }
  const api = createApi();
  if (command === "auth") {
    await verifyMetabaseAuthentication(api);
    console.log("Metabase API authentication succeeded.");
  } else if (command === "inventory") {
    const inventory = await readMetabaseInventory(api);
    for (const item of inventory.cards) {
      console.log(`card/${item.id}/${item.ownership}: ${item.name}`);
    }
    for (const item of inventory.dashboards) {
      console.log(`dashboard/${item.id}/${item.ownership}: ${item.name}`);
    }
  } else if (command === "apply") {
    const plan = await applyMetabaseSetup(api, {
      databaseName: process.env["METABASE_DATABASE_NAME"],
    });
    for (const card of plan.cards)
      console.log(`question/${card.name}: applied`);
    for (const dashboard of plan.dashboards) {
      console.log(`dashboard/${dashboard.name}: applied`);
    }
  } else {
    const { plan } = await loadMetabaseSetupPlan(api);
    if (command === "status") {
      for (const card of plan.cards) {
        console.log(`question/${card.name}: ${card.action}`);
      }
      for (const dashboard of plan.dashboards) {
        console.log(`dashboard/${dashboard.name}: ${dashboard.action}`);
      }
    } else {
      for (const card of plan.cards) {
        console.log(`question/${card.name}: ${card.action}`);
      }
      for (const dashboard of plan.dashboards) {
        console.log(`dashboard/${dashboard.name}: ${dashboard.action}`);
      }
    }
  }
} catch (error) {
  const reason = error instanceof Error ? error.message : "unknown error";
  console.error(`Metabase setup stopped: ${reason}`);
  process.exitCode = 1;
}
