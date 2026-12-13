import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { renderSchedulerUnitFiles } from "../scripts/analytics-scheduler.mjs";

test("renders an hourly user timer that remains disabled after installation", async () => {
  const files = renderSchedulerUnitFiles(
    "/workspace/graft-ai",
    "/usr/bin:/bin",
  );

  assert.match(files.service, /make analytics-scheduler-run/);
  assert.match(files.service, /TimeoutStartSec=21min/);
  assert.match(files.timer, /OnCalendar=hourly/);
  assert.match(files.timer, /Persistent=true/);
  assert.match(files.timer, /WantedBy=timers\.target/);
  const collector = await readFile(
    new URL("../scripts/analytics-collect.sh", import.meta.url),
    "utf8",
  );
  assert.match(collector, /flock -n/);
  assert.match(collector, /timeout --signal=TERM 20m/);
  const installer = await readFile(
    new URL("../scripts/analytics-scheduler.mjs", import.meta.url),
    "utf8",
  );
  assert.match(installer, /execFileSync\("\/usr\/bin\/systemctl"/);
  assert.match(installer, /daemon-reload/);
  assert.doesNotMatch(installer, /systemctl.*enable/);
});
