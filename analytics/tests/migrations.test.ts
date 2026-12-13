import assert from "node:assert/strict";
import test from "node:test";
import { sortMigrationFiles } from "../src/migrations.js";

test("sorts numbered migrations by version, not filename", () => {
  assert.deepEqual(
    sortMigrationFiles(["002_reviews.sql", "001_core.sql", "README.md"]),
    ["001_core.sql", "002_reviews.sql"],
  );
});

test("rejects duplicate migration versions", () => {
  assert.throws(
    () => sortMigrationFiles(["001_core.sql", "001_repeat.sql"]),
    /duplicate migration version: 001/,
  );
});
