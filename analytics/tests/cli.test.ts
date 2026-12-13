import assert from "node:assert/strict";
import test from "node:test";
import { parseCommand } from "../src/cli.js";

test("accepts only supported analytics commands", () => {
  assert.equal(parseCommand(["migrate"]), "migrate");
  assert.equal(parseCommand(["roles"]), "roles");
  assert.equal(parseCommand(["collect"]), "collect");
  assert.equal(parseCommand(["analyze"]), "analyze");
  assert.throws(
    () => parseCommand(["deploy"]),
    /unsupported analytics command/,
  );
});
