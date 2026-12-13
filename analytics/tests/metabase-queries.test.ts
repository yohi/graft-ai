import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import test from "node:test";

const questionsDirectory = new URL("../metabase/questions/", import.meta.url);

async function readQuestion(name: string): Promise<string> {
  const path = new URL(name, questionsDirectory);
  assert.equal(existsSync(path), true, `missing SQL Question: ${name}`);
  if (!existsSync(path)) return "";
  return readFile(path, "utf8");
}

test("Development Overview distinguishes review states and reports its observation time", async () => {
  const overview = await readQuestion("development_overview.sql");
  assert.match(overview, /review_status = 'skip'/);
  assert.match(overview, /review_status = 'not_reviewed'/);
  assert.match(overview, /review_status = 'no_findings'/);
  assert.match(
    overview,
    /review_status IN \('observed', 'findings', 'no_findings'\)/,
  );
  assert.match(overview, /review_status IN \('partial', 'unknown'\)/);
  assert.match(overview, /finding_candidate_count/);
  assert.match(overview, /review_thread_observations/);
  assert.match(overview, /last_observed_at/);

  const collection = await readQuestion("provider_collection_status.sql");
  assert.match(collection, /latest_provider_collection_status/);
  assert.match(collection, /collection_runs/);
  assert.match(collection, /'github-review'/);
  assert.match(collection, /coverage/);
  assert.match(collection, /error_code/);
});

test("review questions preserve unknown classifications and separate resolution from outdated state", async () => {
  const classification = await readQuestion(
    "review_findings_by_classification.sql",
  );
  assert.match(classification, /coalesce\(candidate\.severity, 'unknown'\)/);
  assert.match(
    classification,
    /coalesce\(candidate\.category, 'unclassified'\)/,
  );
  assert.match(classification, /status\.resolved/);
  assert.match(classification, /status\.outdated/);
  assert.match(classification, /last_status_observed_at/);
  for (const filter of [
    "repository_filter",
    "pull_request_filter",
    "severity_filter",
    "category_filter",
    "effort_filter",
  ]) {
    assert.match(classification, new RegExp(`\\{\\{${filter}\\}\\}`));
  }

  const details = await readQuestion("review_finding_details.sql");
  assert.match(details, /candidate\.body_excerpt AS redacted_excerpt/);
  assert.match(details, /candidate\.external_id AS finding_reference/);
  assert.match(details, /candidate\.path/);
  assert.match(details, /candidate\.line/);
  assert.match(details, /pull_request_url/);
  assert.match(details, /\{\{repository_filter\}\}/);
  assert.match(details, /\{\{pull_request_filter\}\}/);
});

test("subscription questions keep Codex windows and CodeRabbit metrics distinct", async () => {
  const codex = await readQuestion("codex_usage_windows.sql");
  assert.match(codex, /'5-hour window'/);
  assert.match(codex, /'weekly window'/);
  assert.match(codex, /usage\.reset_at/);
  assert.match(codex, /duration_minutes/);
  assert.match(codex, /chatgpt_web_usage/);
  assert.match(codex, /latest_collection_status/);

  const coderabbit = await readQuestion("coderabbit_usage_credits.sql");
  assert.match(coderabbit, /Billing-period reviews \(not rolling quota\)/);
  assert.match(coderabbit, /Additional spend/);
  assert.match(coderabbit, /spendCents' ~ '\^\[0-9\]\+\$'/);
  assert.match(coderabbit, /Waived amount/);
  assert.match(coderabbit, /Prepaid credits remaining/);
  assert.match(coderabbit, /NULL::numeric/);
  assert.match(coderabbit, /'unknown'/);
  assert.match(coderabbit, /latest_collection_status/);
  assert.match(
    coderabbit,
    /source_id = 'coderabbit-credits'[\s\S]*?legacy_cli_credits/,
  );
  assert.match(coderabbit, /latest_provider_collection_status/);
  assert.match(coderabbit, /prepaid_credits[\s\S]*?WHERE NOT EXISTS/);
  assert.match(coderabbit, /legacy_cli_credits[\s\S]*?WHERE NOT EXISTS/);
});
