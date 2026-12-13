import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import { execFileSync } from "node:child_process";

function quoteSystemd(value) {
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

export function renderSchedulerUnitFiles(repositoryDirectory, pathValue) {
  const repository = resolve(repositoryDirectory);
  const service = [
    "[Unit]",
    "Description=Collect local Graft AI development analytics",
    "After=default.target",
    "",
    "[Service]",
    "Type=oneshot",
    `WorkingDirectory=${quoteSystemd(repository)}`,
    `Environment=${quoteSystemd(`PATH=${pathValue}`)}`,
    "ExecStart=/usr/bin/make analytics-scheduler-run",
    "TimeoutStartSec=21min",
    "",
  ].join("\n");
  const timer = [
    "[Unit]",
    "Description=Hourly local Graft AI development analytics collection",
    "",
    "[Timer]",
    "OnCalendar=hourly",
    "Persistent=true",
    "Unit=graft-ai-analytics-collect.service",
    "",
    "[Install]",
    "WantedBy=timers.target",
    "",
  ].join("\n");
  return { service, timer };
}

async function install(repositoryDirectory, pathValue) {
  const configHome = process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config");
  const unitDirectory = join(configHome, "systemd", "user");
  const files = renderSchedulerUnitFiles(repositoryDirectory, pathValue);
  await mkdir(unitDirectory, { recursive: true, mode: 0o700 });
  await writeFile(
    join(unitDirectory, "graft-ai-analytics-collect.service"),
    files.service,
    {
      mode: 0o600,
    },
  );
  await writeFile(
    join(unitDirectory, "graft-ai-analytics-collect.timer"),
    files.timer,
    {
      mode: 0o600,
    },
  );
  execFileSync("/usr/bin/systemctl", ["--user", "daemon-reload"], {
    stdio: "inherit",
  });
  console.log("Installed user units. The timer remains disabled.");
}

if (process.argv[2] === "install") {
  const repositoryDirectory = process.argv[3];
  const pathValue = process.argv[4];
  if (!repositoryDirectory || !pathValue) {
    console.error("Usage: analytics-scheduler.mjs install <repo> <PATH>");
    process.exitCode = 2;
  } else {
    await install(repositoryDirectory, pathValue);
  }
}
