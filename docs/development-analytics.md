# Development Analytics

The optional local analytics stack stores read-only observations about selected
GitHub reviews and provider usage. It is separate from the production Workers,
OTel, and Provider Metrics paths.

## Requirements

- Docker Compose
- Node.js and npm
- PostgreSQL integration tests require Docker Compose and use a separate test database
- GitHub CLI authenticated to `github.com` for the configured account
- `GH_CLI_PATH` set to the GitHub CLI's absolute path if it is not installed at
  `/usr/bin/gh`
- A local CodeRabbit User Key file at `~/.config/coderabbit/api-key` to collect
  CodeRabbit usage and credits (optional)
- Codex CLI authenticated for `codex app-server` (optional)

No PostgreSQL server is installed on the host. Compose publishes the database
only at `127.0.0.1:55432`; its named volume persists through normal stop/start.
Credentials default to `$XDG_CONFIG_HOME/graft-ai/analytics` (or
`~/.config/graft-ai/analytics`) and are not printed. The Metabase application
database credential defaults to the matching `graft-ai/metabase` directory.

For an existing checkout whose Compose stack still mounts credentials from
`analytics/.secrets/` or `analytics/.metabase-secrets/`, migrate the active
credentials before switching Compose files. The migration requires both running
Compose services, verifies their project, config, volume, and secret bind
mounts, checks that both reader credentials match, and copies files byte for
byte without removing the source:

```bash
make analytics-credentials-migrate-plan \
  ANALYTICS_SOURCE_SECRET_DIR=/path/to/active/analytics/.secrets \
  METABASE_SOURCE_SECRET_DIR=/path/to/active/analytics/.metabase-secrets
make analytics-credentials-migrate \
  ANALYTICS_SOURCE_SECRET_DIR=/path/to/active/analytics/.secrets \
  METABASE_SOURCE_SECRET_DIR=/path/to/active/analytics/.metabase-secrets
```

Review the plan first. If any active identity or credential check fails, stop;
do not regenerate credentials or remove volumes.

## Start and migrate

From the repository root:

```bash
make analytics-up
make analytics-migrate
```

`analytics-migrate` also starts the stack and initializes the separate
migration, collector, and read-only reader roles. Migrations can be repeated
safely.

Before role setup can change database state, it verifies the connected database
against the selected Compose service, project, PostgreSQL image, loopback-only
port binding, named data volume, and mounted admin credential source. Existing
role credentials are checked with separate fresh connections: the configured
password must connect, and a random incorrect password must be rejected with
PostgreSQL SQLSTATE `28P01`. A trust rule or any other inconclusive connection
failure stops setup. This check does not retry or log either password.

PostgreSQL may record one expected failed-password authentication per role
checked (the admin role on every setup, and the three Analytics roles when
reusing an existing database). These entries are produced by the deliberate
negative control; repeated failures beyond that bounded preflight should be
investigated.

## Collect and analyze

```bash
make analytics-collect
make analytics-analyze
```

Collection fetches only the explicit five-pull-request allowlist in
`analytics/src/github-collector.ts`, the local Codex App Server rate-limit
response, and CodeRabbit `/v1/usage` and `/v1/credits`. It does not create or
submit reviews, comments, or pull requests. Source failures are isolated, and
each result includes a status and coverage summary. Incomplete GitHub runs can
resume from saved pagination checkpoints on a later collection.

The CodeRabbit key must be a regular file owned by the current user, with no
group or other permissions. Its value is read only for the API request and is
never emitted. Missing credentials or provider permission failures are
recorded as blocked; unavailable product fields remain unknown, not zero.

The Codex data is limited to the authenticated local Codex App Server quota
windows. It does not include ChatGPT web usage. CodeRabbit data contains caller
billing-period usage, supported subscription credits, and their availability
status; it does not infer a review allowance when the API reports that field as
unsupported.

## Clean install and tests

```bash
npm --prefix analytics ci
cd analytics
npm run fmt:check
npm run typecheck
npm test
cd ..
```

The default `npm test` command runs PostgreSQL-free unit tests. Integration tests
are opt-in and always target a separate Compose project, port, named volume, and
credential directory:

```bash
make analytics-test-integration
```

The test stack uses project `graft-ai-analytics-test`, port `55433`, volume
`graft-ai-analytics-test-pgdata`, and generated credentials under the ignored
`analytics/.secrets-test/` directory. Its test guard rejects the regular
Analytics database target before reading a credential or opening a connection.

## Shutdown

```bash
make analytics-test-down
make analytics-down
```

`analytics-test-down` and `analytics-down` stop their respective PostgreSQL
containers without deleting either named volume. Stopping the test stack
preserves its test data; do not remove either volume unless its data is
intentionally being discarded.

## Optional Metabase dashboards

Metabase is a separate, optional local stack. It uses its own persistent
PostgreSQL application database and never joins that database to the Analytics
network. Only the Metabase service joins `graft-ai-analytics-internal`, where it
connects to `graft_analytics` as `analytics_reader`. The UI binds to
`127.0.0.1:3001`; it is not published to the LAN or Internet.

### Start

For a new local Analytics database, prepare and migrate it first:

```bash
make analytics-up
make analytics-migrate
make analytics-collect
make analytics-analyze
make analytics-metabase-up
make analytics-metabase-status
```

`ANALYTICS_SECRET_DIR` and `METABASE_SECRET_DIR` default to private XDG
configuration directories outside the checkout. Override them only when the
target Compose containers are already using a different explicitly identified
credential directory. Never start Compose from another worktree against a live
volume until its credential and volume identity have been verified.

The same resolved `METABASE_SECRET_DIR` is used by secret preparation, Compose,
and Make. On a new local installation, the application password is generated
only when Docker confirms the fixed Metabase application volume does not exist.
If that volume exists but the selected directory lacks its password, setup
stops without generating a replacement.
When reusing that volume, Compose waits for Metabase's health check against its
application database; a rejected application credential leaves startup
unhealthy, and does not trigger credential replacement.

The Analytics `reader_password` is copied only if the Metabase copy is absent.
If the source credential differs from the existing Metabase copy, preparation
stops and leaves both unchanged.

For an existing checkout using legacy credential directories, run the
credential migration above before starting the Compose files from this
checkout. A planned migration must show the active Compose config and expected
named volumes; do not use Compose to reconcile a live service before that
preflight succeeds.

For example, to explicitly reuse already-migrated XDG credentials:

```bash
make analytics-metabase-up \
  ANALYTICS_SECRET_DIR="$XDG_CONFIG_HOME/graft-ai/analytics" \
  METABASE_SECRET_DIR="$XDG_CONFIG_HOME/graft-ai/metabase"
```

Do not print passwords or put them in command arguments, Compose files, or Git.
Credential directories are owner-only (`0700`), and credential files are
owner-read/write (`0600`).

The Metabase image is pinned to `v0.61.2` and its verified multi-platform
manifest digest. Its PostgreSQL application database has the separate
`graft-ai-metabase-app-pgdata` named volume. Normal stop/start preserves the
Metabase user, data source, Questions, and Dashboards.

### First-run setup and Analytics connection

Open [http://127.0.0.1:3001](http://127.0.0.1:3001) and complete Metabase's
first-run administrator setup. No default administrator account or password is
provided by this repository.

Add a PostgreSQL data source with these values:

| Setting  | Value                                             |
| -------- | ------------------------------------------------- |
| Host     | `postgres`                                        |
| Port     | `5432`                                            |
| Database | `graft_analytics`                                 |
| Schema   | `analytics`                                       |
| Username | `analytics_reader`                                |
| Password | Local `$METABASE_SECRET_DIR/reader_password` file |

Enter the password directly into Metabase's local connection form. Do not put
it in a URL, shell command, log, screenshot, exported file, or Git-tracked file.
The application database uses the separate `metabase` database and user; it is
not the Analytics data source.

To open Metabase from another computer, keep the service loopback-bound and use
an SSH local forward:

```bash
ssh -N -L 3001:127.0.0.1:3001 <user>@<host>
```

Then open `http://127.0.0.1:3001` on the client. Do not add a tunnel, firewall
rule, or public/LAN listener.

### Provision Questions and Dashboards

The SQL source for each Question is version-controlled under
[`analytics/metabase/questions/`](../analytics/metabase/questions/). After the
administrator and `graft_analytics` data source are configured, create a
Metabase API key for a user authorized to create Questions and Dashboards. Store
it at `${XDG_CONFIG_HOME:-$HOME/.config}/graft-ai/metabase/api_key`. The parent
directory must be owner-only (`0700`) and the key file must be owner-read/write
(`0600`). The Make wrapper passes the key only to its short-lived CLI child,
which sends it in the `X-API-Key` header; the value is not placed in command
arguments or printed:

```bash
make analytics-metabase-plan
make analytics-metabase-dashboard-status
make analytics-metabase-apply
```

Do not put the key value in shell history, a URL, logs, screenshots, or tracked
files. The API client
preflights all existing cards and dashboards before writes. Existing items with
matching names but no graft-ai ownership marker cause the operation to stop;
the setup does not adopt or overwrite them. Re-running setup updates only cards
and dashboards previously created by this setup.

The managed Questions and Dashboard layout are:

| Question name                | SQL file                                |
| ---------------------------- | --------------------------------------- |
| Development Overview         | `development_overview.sql`              |
| Provider Collection Status   | `provider_collection_status.sql`        |
| Findings by Repository       | `review_findings_by_repository.sql`     |
| Findings by Pull Request     | `review_findings_by_pull_request.sql`   |
| Findings by Classification   | `review_findings_by_classification.sql` |
| Finding Details              | `review_finding_details.sql`            |
| Codex Usage Windows          | `codex_usage_windows.sql`               |
| CodeRabbit Usage and Credits | `coderabbit_usage_credits.sql`          |

Field Filter variables map to the SQL table aliases and columns:

- `repository_filter` → `repository.name`
- `pull_request_filter` → `pull_request.number`
- `severity_filter` → `candidate.severity`
- `category_filter` → `candidate.category`
- `effort_filter` → `candidate.effort`

Findings by Repository uses `repository_filter`. Findings by Pull Request and
Finding Details use `repository_filter` and `pull_request_filter`. Findings by
Classification uses all five filters.

| Dashboard                             | Questions                    |
| ------------------------------------- | ---------------------------- |
| Development Overview                  | Development Overview         |
| Development Overview                  | Provider Collection Status   |
| CodeRabbit Review Analysis (graft-ai) | Findings by Repository       |
| CodeRabbit Review Analysis (graft-ai) | Findings by Pull Request     |
| CodeRabbit Review Analysis (graft-ai) | Findings by Classification   |
| CodeRabbit Review Analysis (graft-ai) | Finding Details              |
| Subscription Usage                    | Codex Usage Windows          |
| Subscription Usage                    | CodeRabbit Usage and Credits |

The setup CLI maps the five filters on **CodeRabbit Review Analysis (graft-ai)**
to the matching Field Filter variables on each Question that exposes them. The query
results include repository and PR dimensions for filtering and navigation.

Add a text card to **Subscription Usage** that says: “Claude Subscription and
Ollama Cloud Pro are not collected by this MVP; no usage values are available.”
No collector or usage estimate is implied for those providers.

The cards report Finding _candidates_, not confirmed defects. Preserve
`unknown`/`unclassified` categories; do not infer a severity or effort.
`resolved` and `outdated` are separate observed thread states and do not prove
that a finding was correctly fixed. CodeRabbit billing-period review counts are
not rolling quota consumption. A zero prepaid balance does not mean zero
reviews available. The CodeRabbit rolling allowance remains `unknown` when the
source reports it as unsupported.

For CodeRabbit Credits, the displayed value and `observed_at` are the latest
retained observation, which may be historical. `latest_collection_status` and
`collection_observed_at` describe the latest collection attempt independently.
For example, a previous value can remain visible beside a current blocked,
failed, schema-error, or not-attempted status; that does not mean Credits were
successfully collected in the current run. When no Credits observation exists,
the Question still shows the latest collection state with a null value.

Codex's 5-hour and weekly windows are separate and describe the local Codex App
Server surface, not ChatGPT Web usage. The Questions include observation and
collection timestamps/statuses; no freshness cutoff is inferred. A partial or
failed latest collection must remain visible beside any previously observed
value.

### Refresh, stop, and recover

Collection is manual by default:

```bash
make analytics-collect
make analytics-analyze
```

An optional systemd user timer can be installed without enabling it:

```bash
make analytics-scheduler-install
make analytics-scheduler-status
```

Enable or disable it explicitly when desired:

```bash
make analytics-scheduler-enable
make analytics-scheduler-disable
```

The timer runs hourly when enabled. Collection takes a non-blocking lock and
has a 20-minute timeout; a concurrent run is skipped. Installation only writes
the user service/timer files and reloads systemd; it does not enable the timer
or change user linger settings. A user timer runs only while the user systemd
manager is active.

Refresh the Questions or Dashboards in Metabase after collection. Stop the
optional stack without deleting its data with:

```bash
make analytics-metabase-down
```

Stop the Analytics PostgreSQL separately only when it is no longer needed:

```bash
make analytics-down
```

The tracked SQL files are the source for rebuilding Questions. Dashboards and
Metabase account settings live only in the Metabase application database; do not
commit that database, a credential-bearing export, or local secret files. If
the Analytics reader credential is intentionally rotated, replace only the
ignored Metabase copy after the new Analytics credential is verified, then
rerun `make analytics-metabase-secrets` with the correct `ANALYTICS_SECRET_DIR`.

If the Metabase UI is unavailable, check `make analytics-metabase-status`, the
`127.0.0.1:3001` listener, and the Metabase health endpoint:

```bash
curl --fail http://127.0.0.1:3001/api/health
```

The Analytics PostgreSQL network must already exist before starting the
Metabase Compose file. Starting or stopping Metabase does not start, recreate,
or stop the Analytics PostgreSQL service.
