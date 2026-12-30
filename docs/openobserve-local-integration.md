# Local OpenObserve Integration

[日本語](openobserve-local-integration.ja.md)

Run OpenObserve OSS v1.3.0 (AGPL-3.0) next to the self-hosted OTel stack and
send Alloy's traces, logs and metrics to it. Tempo, Loki, Prometheus, Grafana,
Analytics PostgreSQL and Metabase stay in place.

## Prerequisites

- Docker with Compose v2.24.4 or later, plus `make`, `curl`, `jq`, `openssl` and
  Go 1.26.6 (used offline to generate the synthetic Protobuf fixture).
- Before the first fixture generation, download Go modules once from
  `deploy/otel/alloy` with `go mod download`. Fixture generation then uses
  `GOPROXY=off` and works from the local module cache.
- The existing stack's secrets under `deploy/otel/secrets/`
  (`otel_ingest_token`, `otel_hmac_key`, `grafana_admin_password`). See
  [Free Tier AI Gateway + OTel](free-tier-ai-gateway-otel.md).
- Run all commands from the repository root.

## Routine operations

```bash
make observability-setup
make observability-up
make observability-smoke
make observability-status
```

`observability-setup` starts OpenObserve and reuses existing root and Alloy
credentials, creating only missing credentials. `observability-up` starts
missing Tempo, Loki and Prometheus without recreating running backends, then
recreates Alloy with the required OpenObserve delivery overlay. Delivery
enablement briefly interrupts ingestion and can lose queued data.
An existing rejected or malformed Alloy credential is preserved and causes setup
to stop; the command does not rotate or replace it.

The UI is at `http://127.0.0.1:5080`. The login is in
`deploy/otel/secrets/openobserve.env`.

To stop OpenObserve delivery and the OpenObserve container without touching
other backends or volumes, run:

```bash
make observability-down
```

The legacy `openobserve-*` and `otel-*` targets remain available. Normal
operation does not require them.

### External Access smoke

The normal `observability-smoke` runs an isolated local Compose project. It does
not contact Cloudflare or the operational stack. To send one synthetic
OTLP/HTTP Protobuf trace through an explicitly configured Access/Tunnel
endpoint, set the endpoint and run the separate interactive target:

```bash
export OTEL_SMOKE_EXTERNAL_URL='https://<your-otel-host>/v1/traces'
make observability-smoke-external
```

It prompts without echo for the Access Client ID, Access Client Secret, and
receiver bearer token. It suppresses response headers and body. HTTP 2xx means
ingress receipt only; it does not verify backend delivery or canary
non-persistence. The local smoke verifies delivery to OpenObserve Traces/Logs/Metrics,
Tempo, Loki and Prometheus. External backend verification remains unverified
until the matching trace is inspected in the operational backends.

For setup, both local and external smoke use a generated unique trace/span ID,
23 input tokens, 11 output tokens, 34 total tokens, a 183 ms duration, and
unique synthetic Prompt/Completion canaries. The local smoke reports a backend
as PASS only after matching data is found and both canaries are absent from the
returned search response. This is not a guarantee that every record or backend
was searched; unavailable or inconclusive backends are reported as SKIP or
UNVERIFIED, not as success.

### Update

```bash
git pull --ff-only
make observability-up
make observability-smoke
```

### Cloudflare first-time checklist

- Reuse the existing Tunnel and verify its service points to the Alloy receiver.
- Protect the UI hostname with the existing Access application.
- Configure OTel Service Auth for the receiver hostname.
- Verify both DNS hostnames route through the expected Tunnel.
- Select Protobuf in the Gateway Exporter.
- Add the required Access service-token headers and receiver `Authorization:
  Bearer ...` header to the exporter.

| File in `deploy/otel/secrets/`   | Content                                        | Used by            |
| -------------------------------- | ---------------------------------------------- | ------------------ |
| `openobserve.env`                | Root login (generated once, never overwritten) | OpenObserve, setup |
| `openobserve-alloy.env`          | Alloy's `Authorization` header only            | Alloy              |
| `openobserve-alloy.env.previous` | Previously active header, retained for recovery | Nothing            |

To choose the root e-mail, set `OPENOBSERVE_ROOT_EMAIL` before the first
`openobserve-up`.

## Enable, disable, start, stop

| Task                                           | Command                    |
| ---------------------------------------------- | -------------------------- |
| Enable delivery                                | `make openobserve-enable`  |
| Disable delivery                               | `make openobserve-disable` |
| Start OpenObserve                              | `make openobserve-up`      |
| Stop and remove only the OpenObserve container | `make openobserve-down`    |
| Show state                                     | `make openobserve-status`  |
| Follow OpenObserve logs                        | `make openobserve-logs`    |
| Isolated end-to-end test                       | `make openobserve-smoke`   |

To retire OpenObserve, disable delivery first, then stop it. If OpenObserve is
stopped while delivery is enabled, Alloy keeps retrying and dropping its
OpenObserve data.

Delivery is defined in `deploy/otel/docker-compose.openobserve-delivery.yml`.
**Running `docker compose -f deploy/otel/docker-compose.yml up -d` by itself
recreates Alloy without it**, which silently disables delivery. Use
`make observability-up` or `make openobserve-enable` instead.

Enabling or disabling recreates Alloy. Ingestion is briefly unavailable, and
data still queued in Alloy for any backend can be lost.

## Delivery and data scope

OpenObserve delivery is opt-in. With its three endpoint variables unset, Alloy
does not create OpenObserve destinations. The backend receives the same
sanitized, allowlisted output as the existing pipeline. Authenticated OTLP data
is sanitized immediately after decoding and before Alloy's in-memory ingress
queue. Prompt/completion, message/content, reasoning, tool arguments/results,
metadata and unknown attributes are dropped, not masked. Span Events and their
attributes are not copied; free-form span names other than the exact
`cf.aig.request` marker and all Status messages are discarded. Trace and log
delivery shares the existing sampler; metrics retain their sampling-independent
aggregation.

This guarantee begins at Alloy's receiver. It does not prove that Cloudflare AI
Gateway, the Dedicated OTel Worker, D1, or Cloudflare Queues do not persist
content before Alloy. Do not infer upstream non-persistence from this local
integration. In the repository's Dedicated OTel Worker code, ingress payload
content is retained after credential masking and the serialized ingress
envelope is written to the configured payload store (D1 by default in code).
This does not establish the deployed setting, but it means that path must not
be treated as body-free without a separate change and verification.

Traces and metrics use OTLP/HTTP protobuf. Logs use the existing Loki push format
and the `graft_ai_llm_logs` stream with `model`, `status_code`, `env`, and
`gateway` labels. OpenObserve has separate in-memory backend queues; the existing
Tempo, Loki and Prometheus queues and destinations remain independent. Queues do
not survive an Alloy restart.

The Alloy Trace allowlist can carry scalar GenAI provider, request/response
model, operation, token usage and cost attributes when present in the OTLP
input. Request model is not promoted to response model. Unknown values are not
invented; OpenObserve's model-pricing lookup remains disabled.

### Settings

Export these in the shell or pass them to `make`. The credential script does not
read `deploy/otel/.env`.

| Variable                                             | Default                                                |
| ---------------------------------------------------- | ------------------------------------------------------ |
| `OPENOBSERVE_HTTP_PORT`                              | `5080` (bound to `127.0.0.1`)                          |
| `OPENOBSERVE_ORG`                                    | `default`                                              |
| `OPENOBSERVE_CPU_LIMIT` / `OPENOBSERVE_MEMORY_LIMIT` | `1.0` / `2G`                                           |
| `OPENOBSERVE_TOKEN_NAME`                             | `graft-ai-alloy`                                       |
| `OTEL_COMPOSE_FLAGS`                                 | empty; extra Compose files, such as the override below |
| `OTEL_EXPECTED_LAN_ADDRESS`                          | unset; expected Alloy bind address when a host listener is configured |
| `OTEL_EXPECTED_TRUSTED_PROXY_ADDRESS`                | unset; expected cloudflared address when the tunnel profile is not loaded |

Setup and status verify that Alloy trusts the configured `cloudflared` address.
If an operator override publishes Alloy on the host, set
`OTEL_EXPECTED_LAN_ADDRESS` to the intended bind address; without it the address
is reported as UNVERIFIED. No host address is hard-coded.
If a custom override changes the cloudflared IP, set
`OTEL_EXPECTED_TRUSTED_PROXY_ADDRESS` to that address; otherwise the override
check is reported as UNVERIFIED. The base config's trusted proxy contract is
still checked by `otel-validate`.

### Subnet conflicts

The stack uses `172.30.0.0/24`. If Docker reports `Pool overlaps`, keep a local,
untracked override that moves the subnet together with the addresses that depend
on it:

```yaml
# my-subnet.yml
services:
  alloy:
    environment:
      OTEL_TRUSTED_PROXY_CIDRS: 192.168.250.10/32
  cloudflared:
    networks:
      otel:
        ipv4_address: 192.168.250.10
  smoke:
    networks:
      otel:
        ipv4_address: 192.168.250.20
networks:
  otel:
    ipam:
      config: !override
        - subnet: 192.168.250.0/24
```

Pass `OTEL_COMPOSE_FLAGS="-f my-subnet.yml"` to every `make observability-*`
or `make openobserve-*` command that uses Compose.

## Dashboard

Import `deploy/otel/openobserve/dashboards/llm-overview.json` in the UI:
**Dashboards → Import → upload the file → Import**. Each import creates a new
copy, so delete the old one first when updating.

It refreshes every 30 seconds and shows the last hour.

| Panel                    | Source and meaning                                          |
| ------------------------ | ----------------------------------------------------------- |
| Traces, Logs             | Count per interval                                          |
| Requests and HTTP errors | Metrics; errors are HTTP 4xx and 5xx                        |
| Request latency          | P50 and P95 of request spans                                |
| Services                 | Traces, spans, error spans and last seen per `service.name` |
| Span names               | Count, errors and duration per span name                    |

Trace-based panels cover sampled traces only (`OTEL_SAMPLING_RATE`). A panel
reports an error until its stream has received data.

## Token scope and revocation

Alloy uses an organization **ingestion token**. It can send data; reading,
searching, user, dashboard and token APIs return `401`. It is not the root login.
For OpenObserve OSS v1.3.0, the token value (prefixed `o2oi_`) is the Basic-auth
password and the non-email token name is the username. The setup script sends
root credentials only to an HTTP loopback URL for local setup. It rejects
email-shaped token names and user/service-account credentials. Alloy disables
only the optional OpenObserve destinations when the token authorization or an
optional endpoint is missing or malformed; Tempo, Loki and Prometheus remain
configured.

Setup, smoke, and Alloy's OpenObserve clients ignore proxy environment/configuration
and do not follow redirects. This constrains these requests only; it is not a
process-wide or container-wide egress-isolation guarantee.

OpenObserve also creates an enabled token named `default`, which graft-ai does
not use. If no other consumer needs it, open **IAM → Ingestion Tokens**, select
`default`, choose **Disable**, and verify that its status is disabled.

### Replacing an ingestion token safely

If setup reports that an existing credential was rejected (including HTTP 401
or 403), stop. The guard preserves `openobserve-alloy.env` and does not rotate
or replace it. Keep that file and the OpenObserve data volume together; the
volume retains its original root login. Do not disable the old token first.

When an Owner has approved preparing a replacement, pre-validate it separately
with the existing root credential file. This validates the new token with a
loopback ingest request without changing Alloy's active credential file:

```bash
replacement_name='graft-ai-alloy-next'
stage_dir="$(mktemp -d)"
chmod 700 "${stage_dir}"
cp deploy/otel/secrets/openobserve.env "${stage_dir}/openobserve.env"
chmod 600 "${stage_dir}/openobserve.env"
OPENOBSERVE_SECRETS_DIR="${stage_dir}" \
  OPENOBSERVE_TOKEN_NAME="${replacement_name}" \
  bash deploy/otel/scripts/prepare-openobserve-credentials.sh
```

Review the result without printing credential contents. Preserve a mode-600 copy
of the active `openobserve-alloy.env` in the staging directory before the
exchange:

```bash
cp deploy/otel/secrets/openobserve-alloy.env \
  "${stage_dir}/openobserve-alloy.env.previous"
chmod 600 "${stage_dir}/openobserve-alloy.env.previous"
```

The staged token must pass the script's local ingestion check before an Owner explicitly exchanges
`openobserve-alloy.env` for the staged file and enables delivery with the same
`OPENOBSERVE_TOKEN_NAME`. Keep the prior file and token intact during this
exchange.

After the exchange, verify delivery in the operational backend. The external
smoke's HTTP 2xx reports ingress receipt only; it is not delivery confirmation.
Only after the Owner confirms backend delivery, open **IAM → Ingestion Tokens**,
select the old token by name, choose **Disable**, and verify that its status is
disabled. `make openobserve-disable` stops delivery; it does not disable an
ingestion token. If backend confirmation is unavailable or incomplete,
**HOLD**: keep the old token enabled and preserve both credential files and the
volume. Do not infer that the replacement works from a local isolated smoke.

## Volumes and data

- Data lives in the persistent `graft-ai-otel_openobserve-data` volume. Compose
  currently sets `ZO_COMPACT_DATA_RETENTION_DAYS=30`, but actual payload
  retention has not been verified and no Owner approval record for a 30-day
  exception was found. This is an unverified configuration value, not a
  retention guarantee.
- **Do not run `docker compose down -v` or `docker volume rm`** on this stack.
  `make openobserve-down` keeps all volumes.
- The volume keeps the root login it was first started with. Keep
  `openobserve.env` with it; a newly generated file cannot log in.
- A backup and restore procedure has not been verified.

## Network traffic

In normal operation OpenObserve needs no outbound connection. The Compose file
sets:

| Setting                          | Without it                                                                   |
| -------------------------------- | ---------------------------------------------------------------------------- |
| `ZO_TELEMETRY=false`             | Usage telemetry to `e1.zinclabs.dev`                                         |
| `ZO_MMDB_DISABLE_DOWNLOAD=true`  | GeoIP database checks and downloads from `geoip.zinclabs.dev`                |
| `ZO_MODEL_PRICING_ENABLED=false` | Model price list from `raw.githubusercontent.com` at start and every 6 hours |

The last two are plain `GET` requests with no telemetry content; they expose the
host's IP address and timing. Disabling them removes GeoIP enrichment and
OpenObserve's own cost calculation. graft-ai uses neither: it sends no client IP
and reports cost itself. Pulling images and building Alloy still need network
access.

## Troubleshooting

| Symptom                                   | Check                                                                                                                 |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Nothing arrives                           | `docker compose -f deploy/otel/docker-compose.yml logs alloy` for `backend request failed backend=openobserve-…`      |
| Failures by cause                         | Prometheus metric `otel_backend_export_failures_total` (`backend`, `status_class`), via Grafana                       |
| `status=401`                              | Run `make openobserve-enable`; for a disabled token see above                                                         |
| `Root login was rejected`                 | `openobserve.env` does not match the volume; restore the original                                                     |
| Results differ between runs, random `401` | Two stacks share one Docker network, so `alloy` or `openobserve` resolves to either. Each stack needs its own network |
| `Pool overlaps`                           | See subnet conflicts                                                                                                  |
| Empty panels                              | Time range, sampling, and whether delivery is enabled                                                                 |

`make openobserve-smoke` creates a per-run Compose project, network, volume and
temporary credentials. It cleans only that run's project after it has attempted
startup. A port or subnet conflict fails the smoke run; it must not remove
another project or volume. The default subnet is `172.28.231.0/24`; change the
prefix with `OPENOBSERVE_SMOKE_SUBNET_PREFIX`.

## Rollback

```bash
make openobserve-disable
make openobserve-down
```

Tempo, Loki and Prometheus delivery continues. The OpenObserve volume,
credentials and dashboards are kept; `make openobserve-up` and
`make openobserve-enable` bring them back.

## Limitations

- **Data is lost during an OpenObserve outage and is not sent again.** Each item
  is tried three times within seconds (a hanging server adds a 10-second timeout
  per try). Queues are in memory and do not survive an Alloy restart. Other
  backends are unaffected.
- HTTP status is not searchable on OpenObserve traces: OpenObserve uses the
  `status_code` column for the span status. Metrics and Tempo keep the HTTP
  status.
- Agent name, session ID and tool name are not collected (existing attribute
  allowlist). Span names and parent-child links are the only agent view.
- Trace-log correlation searches `trace_id` inside the log `message`.
- An OTLP HTTP 200 can report partial success. The Alloy dispatcher observes
  only bounded response fields and does not retry a partially accepted request;
  error text is not logged. Loki push responses use their separate HTTP contract.
- Not verified: high load, 30-day retention, duplicate or malformed input,
  access through Cloudflare Tunnel.

## Future publication through Cloudflare

Not configured or authorized by this local integration. This is a future
checklist, not approval to publish. If publication is separately approved, keep
this policy:

1. Use the Cloudflare **Free** plan with the existing managed Tunnel. Confirm the
   current plan limits first; do not add paid or usage-based features.
2. Create the Cloudflare **Access** application **before** the public hostname.
   Deny by default and allow only named owner identities, for every path
   including `/api/`.
3. Point the hostname to `http://openobserve:5080`. Keep the host port on
   `127.0.0.1`.
4. Keep the OpenObserve login as a second layer. Do not publish the root or
   ingestion credential.
5. Alloy keeps delivering over the internal network; do not expose an
   OpenObserve ingestion path for it.
