import { resolve } from "node:path";
import { ensureSecrets } from "./secrets.js";

const directory = resolve(process.env["ANALYTICS_SECRET_DIR"] ?? ".secrets");
const statuses = await ensureSecrets(directory);
const created = statuses.filter((status) => status === "created").length;
console.log(
  `Analytics credential files ready (${created} generated; values not displayed).`,
);
