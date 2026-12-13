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
The database credentials are generated under the ignored `analytics/.secrets/`
directory and are not printed.

## Start and migrate

From the repository root:

```bash
make analytics-up
make analytics-migrate
```

`analytics-migrate` also starts the stack and initializes the separate
migration, collector, and read-only reader roles. Migrations can be repeated
safely.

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

If the `graft-ai-analytics` Compose project is already running from another
worktree, do not run `make analytics-up` or `make analytics-migrate` from this
checkout: the latter depends on the former, and Compose may reconcile the
existing PostgreSQL container against a different file path. Keep the existing
container, credentials, and volume, and point Metabase secret setup at the
existing Analytics credential directory:

```bash
make analytics-metabase-up \
  ANALYTICS_SECRET_DIR=/path/to/existing-worktree/analytics/.secrets
```

If a migration is pending, run it from this checkout without invoking Compose:

```bash
cd analytics
ANALYTICS_SECRET_DIR=/path/to/existing-worktree/analytics/.secrets \
  npm run cli -- migrate
cd ..
```

`ANALYTICS_SECRET_DIR` is a local path and must not be committed. The default
Metabase secret directory is the ignored `analytics/.metabase-secrets/`. Set
`METABASE_SECRET_DIR` to an absolute, user-private directory outside the
checkout to share the same credentials between worktrees:

```bash
install -d -m 700 "$HOME/.local/share/graft-ai/metabase-secrets"
make analytics-metabase-up \
  METABASE_SECRET_DIR="$HOME/.local/share/graft-ai/metabase-secrets" \
  ANALYTICS_SECRET_DIR=/path/to/existing-worktree/analytics/.secrets
```

The same resolved `METABASE_SECRET_DIR` is used by secret preparation, Compose,
and Make. The directory and credential files are restricted to the current user
and must remain outside Git. On a new installation, the app database password
is generated only when Docker confirms that the fixed Metabase application
volume does not exist. If Docker is unavailable or volume state cannot be
checked, preparation fails and Compose is not run.

An existing `graft-ai-metabase-app-pgdata` volume requires its matching
`app_db_password`. If the selected directory lacks that file, setup stops
without generating a replacement. Continue an existing installation by
explicitly setting `METABASE_SECRET_DIR` to the existing directory containing
that password. The prior default `analytics/.metabase-secrets/` remains a
supported explicit path for the worktree that owns the existing credentials.
Do not copy, regenerate, rotate, or guess the application password. If its
location is unknown, stop and ask the owner to locate the matching credential;
do not start Compose, remove the volume, or initialize another database.

The Analytics `reader_password` is copied only if the Metabase copy is absent.
If the source credential differs from the existing Metabase copy, preparation
stops and leaves both unchanged. The owner must verify which Analytics
credential is active and explicitly repair only the Metabase copy before
retrying; never overwrite it automatically. This procedure does not change the
Analytics credentials or grant additional database privileges.

The Metabase image is pinned to `v0.61.2` and its verified multi-platform
manifest digest. Its PostgreSQL application database has the separate
`graft-ai-metabase-app-pgdata` named volume. Normal stop/start preserves the
Metabase user, data source, Questions, and Dashboards.

### First-run setup and Analytics connection

Open [http://127.0.0.1:3001](http://127.0.0.1:3001) and complete Metabase's
first-run administrator setup. No default administrator account or password is
provided by this repository.

Add a PostgreSQL data source with these values:

| Setting | Value |
| --- | --- |
| Host | `postgres` |
| Port | `5432` |
| Database | `graft_analytics` |
| Schema | `analytics` |
| Username | `analytics_reader` |
| Password | Local `analytics/.metabase-secrets/reader_password` file |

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

### Create the saved Questions and Dashboards

The SQL source for every Question is version-controlled under
[`analytics/metabase/questions/`](../analytics/metabase/questions/). The
Metabase OSS serialization CLI and serialization API are not used because
serialization is a paid-edition feature. The general Metabase API is
unversioned, so this MVP avoids depending on it. After the administrator and
data source are configured:

1. In Metabase, create each Question using the SQL editor, select the
   `graft_analytics` data source, paste the matching SQL file, and save it with
   the name in the table.
2. Use Field Filter variables where shown. Map each variable to the specified
   SQL table alias and column. Keep the variable name unchanged so a dashboard
   filter can connect to it.
3. Create the three Dashboards and add the saved Questions listed below.

| Question name | SQL file |
| --- | --- |
| Development Overview | `development_overview.sql` |
| Provider Collection Status | `provider_collection_status.sql` |
| Findings by Repository | `review_findings_by_repository.sql` |
| Findings by Pull Request | `review_findings_by_pull_request.sql` |
| Findings by Classification | `review_findings_by_classification.sql` |
| Finding Details | `review_finding_details.sql` |
| Codex Usage Windows | `codex_usage_windows.sql` |
| CodeRabbit Usage and Credits | `coderabbit_usage_credits.sql` |

Map Field Filter variables to their SQL table aliases and columns:

- `repository_filter` → `repository.name`
- `pull_request_filter` → `pull_request.number`
- `severity_filter` → `candidate.severity`
- `category_filter` → `candidate.category`
- `effort_filter` → `candidate.effort`

Findings by Repository uses `repository_filter`. Findings by Pull Request and
Finding Details use `repository_filter` and `pull_request_filter`. Findings by
Classification uses all five filters.

| Dashboard | Questions |
| --- | --- |
| Development Overview | Development Overview |
| Development Overview | Provider Collection Status |
| CodeRabbit Review Analysis | Findings by Repository |
| CodeRabbit Review Analysis | Findings by Pull Request |
| CodeRabbit Review Analysis | Findings by Classification |
| CodeRabbit Review Analysis | Finding Details |
| Subscription Usage | Codex Usage Windows |
| Subscription Usage | CodeRabbit Usage and Credits |

On **CodeRabbit Review Analysis**, add dashboard filters for Repository,
Pull Request number, Severity, Category, and Effort, and connect each filter to
the matching Field Filter variable on the Questions that expose it. The query
results include repository and PR dimensions for filtering and navigation.

Add a text card to **Subscription Usage** that says: “Claude Subscription and
Ollama Cloud Pro are not collected by this MVP; no usage values are available.”
No collector or usage estimate is implied for those providers.

The cards report Finding *candidates*, not confirmed defects. Preserve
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

Collection remains manual; this stack does not add a scheduler:

```bash
make analytics-collect
make analytics-analyze
```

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
