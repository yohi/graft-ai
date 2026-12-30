#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "$0")/../../.." && pwd)"
compose_file="${repo_root}/deploy/otel/docker-compose.yml"
oo_compose_file="${repo_root}/deploy/otel/docker-compose.openobserve.yml"
temp_dir="$(mktemp -d)"
static_override_file="${temp_dir}/docker-compose.openobserve-smoke-static.override.yml"
dynamic_override_file="${temp_dir}/docker-compose.openobserve-smoke-dynamic.override.yml"
protobuf_payload="${temp_dir}/synthetic-acceptance.pb"
# Create a placeholder so the cleanup trap can reference the dynamic override
# even before Phase 2 writes the real content.
printf 'services:\n' >"${dynamic_override_file}"
temp_secrets="${temp_dir}/secrets"
mkdir -p "${temp_secrets}"

# Every secret is ephemeral; the developer's real credentials are never read.
smoke_root_email="smoke-root@graft-ai.local"
smoke_root_password="$(openssl rand -hex 16)Aa1!"
printf 'ZO_ROOT_USER_EMAIL=%s\nZO_ROOT_USER_PASSWORD=%s\n' \
  "$smoke_root_email" "$smoke_root_password" >"${temp_secrets}/openobserve.env"
export OPENOBSERVE_SECRETS_DIR="${temp_secrets}"
printf '%s' 'test-token' >"${temp_secrets}/otel_ingest_token"
printf '%s' 'test-hmac-key' >"${temp_secrets}/otel_hmac_key"
printf '%s' 'test-admin-password' >"${temp_secrets}/grafana_admin_password"
printf '%s' 'unused-tunnel-token' >"${temp_secrets}/cloudflared_token"

project_name="graft-ai-otel-openobserve-smoke-$$-$(openssl rand -hex 8)"
openobserve_host_port="5081"
openobserve_url="http://127.0.0.1:${openobserve_host_port}"
alloy_module="${repo_root}/deploy/otel/alloy"
# First three octets of the smoke stack's private /24. Override if it collides
# with another Docker network on this host.
subnet_prefix="${OPENOBSERVE_SMOKE_SUBNET_PREFIX:-172.28.231}"
root_basic="$(printf '%s:%s' "${smoke_root_email}" "${smoke_root_password}" | base64 -w0)"
cleanup_owned=0

# shellcheck disable=SC2329 # Invoked by the EXIT trap.
cleanup() {
  if [ "$cleanup_owned" -eq 1 ]; then
    docker compose -f "$compose_file" -f "$oo_compose_file" -f "$static_override_file" -f "$dynamic_override_file" \
      --project-name "$project_name" \
      --profile openobserve --profile smoke \
      down --volumes --remove-orphans >/dev/null 2>&1 || true
  fi
  rm -rf -- "$temp_dir"
}

trap cleanup EXIT

# Static override used in both provisioning and test phases. It only needs the
# host port for OpenObserve and a Docker network owned by this smoke project.
cat >"$static_override_file" <<EOF
services:
  openobserve:
    ports: !override
      - "127.0.0.1:${openobserve_host_port}:5080"
networks:
  otel: !override
    name: ${project_name}
    ipam:
      config:
        - subnet: ${subnet_prefix}.0/24
EOF

wait_for_openobserve() {
  echo "Waiting for OpenObserve to become ready..."
  local deadline=$((SECONDS + 120))
  while [ "$SECONDS" -lt "$deadline" ]; do
    if curl -q --proxy '' --noproxy '*' -sf --max-time 5 "${openobserve_url}/healthz" >/dev/null 2>&1; then
      echo "OpenObserve /healthz ready"
      return 0
    fi
    sleep 1
  done
  echo "OpenObserve did not become ready in time" >&2
  return 1
}

provision_ingestion_token() {
  echo "Provisioning OpenObserve ingestion token..."
  local token_name
  token_name="graft-ai-alloy-smoke-$(date +%s)-$(openssl rand -hex 4)"
  local create_response
  create_response="$(curl -q --proxy '' --noproxy '*' -sS --max-time 10 -X POST \
    "${openobserve_url}/api/default/ingestion-tokens" \
    -H "Authorization: Basic ${root_basic}" \
    -H "Content-Type: application/json" \
    -d "{\"name\":\"${token_name}\",\"description\":\"Alloy smoke-test ingestion token\"}" 2>&1)"

  local token_value
  token_value="$(printf '%s' "$create_response" | jq -r '.data.token // .token // empty')"
  if [ -z "$token_value" ]; then
    echo "Failed to create OpenObserve ingestion token (response withheld: it may contain credentials)" >&2
    return 1
  fi

  # OpenObserve ingestion tokens authenticate as Basic username=token-name,
  # password=token-value.
  local token_basic
  token_basic="$(printf '%s:%s' "$token_name" "$token_value" | base64 -w0)"
  openobserve_auth="Basic ${token_basic}"

  # Wait until the freshly created token is accepted by an ingestion endpoint.
  # Ingestion tokens are rejected on non-ingestion paths such as /streams, so
  # probe the actual OTLP traces endpoint with an empty body.
  echo "Waiting for OpenObserve ingestion token auth to stabilize..."
  local stable_seconds=0
  local required_stable_seconds=8
  local poll_interval=1
  local deadline=$((SECONDS + 120))
  while [ "$SECONDS" -lt "$deadline" ]; do
    local status
    if status="$(curl -q --proxy '' --noproxy '*' -s --max-time 10 -o /dev/null -w "%{http_code}" -X POST \
      "${openobserve_url}/api/default/v1/traces" \
      -H "Authorization: ${openobserve_auth}" \
      -H "Content-Type: application/json" \
      -d '{"resourceSpans":[]}')"; then
      if [ "$status" = "200" ]; then
        stable_seconds=$((stable_seconds + poll_interval))
        if [ "$stable_seconds" -ge "$required_stable_seconds" ]; then
          echo "OpenObserve ingestion token auth is stable"
          return 0
        fi
      else
        stable_seconds=0
        echo "OpenObserve auth returned HTTP ${status}, resetting stability window"
      fi
    else
      stable_seconds=0
      echo "OpenObserve auth request failed, resetting stability window"
    fi
    sleep "$poll_interval"
  done
  echo "OpenObserve ingestion token auth did not stabilize in time" >&2
  return 1
}

# Fail closed before starting anything: a smoke stack that joins a network used by
# another stack resolves alloy/openobserve to either stack's containers, so
# telemetry and searches silently cross between them.
assert_isolated_network() {
  local network
  network="$(docker compose -f "$compose_file" -f "$oo_compose_file" -f "$static_override_file" \
    --project-name "$project_name" --profile openobserve \
    config --format json | jq -c '.networks.otel')"
  if ! jq -e --arg name "$project_name" '.name == $name and (.external // false) == false' \
    <<<"$network" >/dev/null; then
    echo "Smoke stack must own its Docker network '${project_name}', got: ${network}" >&2
    return 1
  fi
}

assert_isolated_network

# Phase 1: start only OpenObserve so we can provision an ingestion token before
# the Alloy collector starts.
cleanup_owned=1
docker compose -f "$compose_file" -f "$oo_compose_file" -f "$static_override_file" \
  --project-name "$project_name" \
  --profile openobserve \
  up -d openobserve

wait_for_openobserve
provision_ingestion_token

# Generate the fixture after Phase 1 so its span timestamp remains inside the
# backend search window when Phase 2 starts.
trace_start_time_unix_nano="$(date +%s)000000000"
payload_summary="$(
  cd "${alloy_module}"
  GOTOOLCHAIN=local GOPROXY=off GOSUMDB=off go run ./cmd/otel-acceptance \
    --output "${protobuf_payload}"
)"
trace_id="$(sed -n 's/^trace_id=//p' <<<"${payload_summary}")"
span_id="$(sed -n 's/^span_id=//p' <<<"${payload_summary}")"
if [[ ! "${trace_id}" =~ ^[0-9a-f]{32}$ || ! "${span_id}" =~ ^[0-9a-f]{16}$ ]]; then
  echo "Synthetic Protobuf generator returned invalid identifiers; no request sent." >&2
  exit 1
fi
chmod 600 "${protobuf_payload}"
echo "Prepared synthetic Protobuf trace ${trace_id} (payload withheld)"

# Phase 2: run the full stack with Alloy and the smoke script using the freshly
# provisioned ingestion token.
cat >"$dynamic_override_file" <<EOF
services:
  grafana:
    ports: !override []
  alloy:
    environment:
      OTEL_OPENOBSERVE_TRACES_URL: http://openobserve:5080/api/default/v1/traces
      OTEL_OPENOBSERVE_METRICS_URL: http://openobserve:5080/api/default/v1/metrics
      OTEL_OPENOBSERVE_LOGS_URL: http://openobserve:5080/api/default/loki/api/v1/push
      OTEL_OPENOBSERVE_AUTHORIZATION: ${openobserve_auth}
      OTEL_TRUSTED_PROXY_CIDRS: ${subnet_prefix}.20/32
  smoke:
    command: ["node", "/workspace/deploy/otel/scripts/openobserve-smoke.mjs"]
    environment:
      OTEL_SMOKE_TOKEN: test-token
      OTEL_SMOKE_URL: http://alloy:4318/v1/traces
      OTEL_OPENOBSERVE_URL: http://openobserve:5080
      OTEL_OPENOBSERVE_AUTHORIZATION: ${openobserve_auth}
      OTEL_OPENOBSERVE_ROOT_EMAIL: ${smoke_root_email}
      OTEL_OPENOBSERVE_ROOT_PASSWORD: ${smoke_root_password}
      OTEL_SMOKE_PROTOBUF_FILE: /tmp/synthetic-acceptance.pb
      OTEL_SMOKE_TRACE_ID: ${trace_id}
      OTEL_SMOKE_SPAN_ID: ${span_id}
      OTEL_SMOKE_TRACE_START_TIME_UNIX_NANO: "${trace_start_time_unix_nano}"
      OTEL_SMOKE_PROMETHEUS_URL: http://prometheus:9090
      OTEL_SMOKE_LOKI_URL: http://loki:3100
      OTEL_SMOKE_TEMPO_URL: http://tempo:3200
      OTEL_OPENOBSERVE_STARTUP_SETTLE_SECONDS: "0"
      OTEL_OPENOBSERVE_FLUSH_WAIT_SECONDS: "30"
    volumes:
      - ${protobuf_payload}:/tmp/synthetic-acceptance.pb:ro
    networks:
      otel:
        ipv4_address: ${subnet_prefix}.20
secrets:
  otel_ingest_token:
    file: ${temp_secrets}/otel_ingest_token
  otel_hmac_key:
    file: ${temp_secrets}/otel_hmac_key
  grafana_admin_password:
    file: ${temp_secrets}/grafana_admin_password
  cloudflared_token:
    file: ${temp_secrets}/cloudflared_token
EOF

set +e
docker compose -f "$compose_file" -f "$oo_compose_file" -f "$static_override_file" -f "$dynamic_override_file" \
  --project-name "$project_name" \
  --profile openobserve --profile smoke \
  up --build --abort-on-container-exit --exit-code-from smoke

test_exit_code=$?
set -e

if [ "$test_exit_code" -ne 0 ]; then
  echo "=== smoke test failed with exit code ${test_exit_code}; capturing logs ==="
  docker compose -f "$compose_file" -f "$oo_compose_file" -f "$static_override_file" -f "$dynamic_override_file" \
    --project-name "$project_name" \
    --profile openobserve --profile smoke \
    logs --no-color --tail 400 >"${temp_dir}/compose-logs.txt" 2>&1 || true
  grep -E 'smoke-1|alloy-1|openobserve-1.*POST /api/default' "${temp_dir}/compose-logs.txt" | tail -120 || true
fi

exit "$test_exit_code"
