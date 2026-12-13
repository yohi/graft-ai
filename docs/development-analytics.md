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
