#!/usr/bin/env bash
set -euo pipefail

# Prepare the local OpenObserve credentials. Safe to run repeatedly.
#
#   prepare-openobserve-credentials.sh root    root login only (no network)
#   prepare-openobserve-credentials.sh         root login, then Alloy's token
#
# Root credentials are used only for setup and the UI. Alloy authenticates with
# an org-level ingestion token, which can ingest but cannot read or administer.
# Nothing secret is printed.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SECRETS_DIR="${OPENOBSERVE_SECRETS_DIR:-$(dirname "${SCRIPT_DIR}")/secrets}"
ROOT_ENV_FILE="${SECRETS_DIR}/openobserve.env"
ALLOY_ENV_FILE="${SECRETS_DIR}/openobserve-alloy.env"

# Host-side URL, used only by this script. Alloy's in-network URLs are defined in
# docker-compose.openobserve-delivery.yml.
OPENOBSERVE_URL="${OPENOBSERVE_URL:-http://127.0.0.1:${OPENOBSERVE_HTTP_PORT:-5080}}"
ORG="${OPENOBSERVE_ORG:-default}"
TOKEN_NAME="${OPENOBSERVE_TOKEN_NAME:-graft-ai-alloy}"
WAIT_SECONDS="${OPENOBSERVE_WAIT_SECONDS:-60}"

umask 077

die() {
  printf '%s\n' "$1" >&2
  exit 1
}

ensure_root_credentials() {
  if [ -s "${ROOT_ENV_FILE}" ]; then
    printf '%s\n' "Root credentials already exist: ${ROOT_ENV_FILE}"
    return 0
  fi
  mkdir -p "${SECRETS_DIR}" # umask 077: a new directory is private
  local password
  password="$(openssl rand -hex 16)Aa1!"
  printf 'ZO_ROOT_USER_EMAIL=%s\nZO_ROOT_USER_PASSWORD=%s\n' \
    "${OPENOBSERVE_ROOT_EMAIL:-root@graft-ai.local}" "${password}" >"${ROOT_ENV_FILE}"
  printf '%s\n' "Generated root credentials: ${ROOT_ENV_FILE}"
}

# Value of KEY=value in an env file, without surrounding quotes.
env_value() {
  sed -n "s/^$2=//p" "$1" | head -n 1 | sed -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'$/\1/"
}

base64_line() {
  printf '%s' "$1" | base64 | tr -d '\n'
}

# HTTP status of an empty OTLP export with the given Authorization value.
ingest_status() {
  curl -s -o /dev/null -w '%{http_code}' --max-time 10 -X POST \
    -H @<(printf 'Authorization: %s\n' "$1") \
    -H 'Content-Type: application/json' \
    -d '{"resourceSpans":[]}' \
    "${OPENOBSERVE_URL}/api/${ORG}/v1/traces" || true
}

# Root-authenticated API call; the response body is returned, never printed.
root_api() {
  local root_basic
  root_basic="$(base64_line "$(env_value "${ROOT_ENV_FILE}" ZO_ROOT_USER_EMAIL):$(env_value "${ROOT_ENV_FILE}" ZO_ROOT_USER_PASSWORD)")"
  curl -fsS --max-time 10 \
    -H @<(printf 'Authorization: Basic %s\n' "${root_basic}") \
    -H 'Content-Type: application/json' \
    "$@"
}

wait_for_openobserve() {
  local deadline=$((SECONDS + WAIT_SECONDS))
  until curl -fsS -o /dev/null --max-time 2 "${OPENOBSERVE_URL}/healthz" 2>/dev/null; do
    [ "${SECONDS}" -lt "${deadline}" ] || die "OpenObserve is not reachable at ${OPENOBSERVE_URL}. Start it with 'make openobserve-up'."
    sleep 1
  done
}

# True when the Alloy env file already holds a working ingestion token.
current_credential_works() {
  [ -s "${ALLOY_ENV_FILE}" ] || return 1
  local auth user
  auth="$(env_value "${ALLOY_ENV_FILE}" OTEL_OPENOBSERVE_AUTHORIZATION)"
  user="$(printf '%s' "${auth#Basic }" | base64 -d 2>/dev/null | cut -d: -f1)" || return 1
  # A requested name must match. Otherwise any working token is kept, but never a
  # user or service account login (those are e-mail addresses and can read data).
  if [ -n "${OPENOBSERVE_TOKEN_NAME:-}" ]; then
    [ "${user}" = "${TOKEN_NAME}" ] || return 1
  else
    [[ "${user}" != *@* ]] || return 1
  fi
  case "$(ingest_status "${auth}")" in
    200) return 0 ;;
    401 | 403) return 1 ;;
    *) die "Could not verify the existing credential; nothing was changed." ;;
  esac
}

ensure_ingestion_token() {
  wait_for_openobserve
  if current_credential_works; then
    printf '%s\n' "Ingestion credential is valid; nothing to do: ${ALLOY_ENV_FILE}"
    return 0
  fi

  local tokens_url="${OPENOBSERVE_URL}/api/${ORG}/ingestion-tokens"
  local tokens entry token
  tokens="$(root_api "${tokens_url}")" ||
    die "Root login was rejected or the token API failed. The OpenObserve volume keeps the credentials it was first started with: restore the original ${ROOT_ENV_FILE}. Do not delete the volume."
  entry="$(jq -c --arg name "${TOKEN_NAME}" 'first(.data[]? | select(.name == $name)) // empty' <<<"${tokens}")"
  if [ -z "${entry}" ]; then
    entry="$(root_api -X POST -d "$(jq -nc --arg name "${TOKEN_NAME}" '{name: $name, description: "graft-ai Alloy OTel delivery"}')" "${tokens_url}" | jq -c '.data // empty')" ||
      die "Ingestion token creation failed."
    printf '%s\n' "Created ingestion token '${TOKEN_NAME}'"
  elif [ "$(jq -r '.enabled' <<<"${entry}")" = "false" ]; then
    die "Ingestion token '${TOKEN_NAME}' is disabled. Re-enable it in OpenObserve, or set OPENOBSERVE_TOKEN_NAME to issue a new one."
  fi
  token="$(jq -r '.token // empty' <<<"${entry}")"
  [ -n "${token}" ] || die "The token API response had no token value."

  local auth
  auth="Basic $(base64_line "${TOKEN_NAME}:${token}")"
  local attempt
  for attempt in 1 2 3 4 5 6 7 8 9 10; do
    [ "$(ingest_status "${auth}")" = "200" ] && break
    [ "${attempt}" -lt 10 ] || die "OpenObserve rejects the new credential; nothing was written."
    sleep 1
  done

  # Keep the file being replaced, then swap the new one in atomically.
  if [ -s "${ALLOY_ENV_FILE}" ]; then
    cp "${ALLOY_ENV_FILE}" "${ALLOY_ENV_FILE}.previous"
    chmod 600 "${ALLOY_ENV_FILE}.previous" # the source may have had a looser mode
  fi
  local staged
  staged="$(mktemp "${ALLOY_ENV_FILE}.XXXXXX")"
  printf 'OTEL_OPENOBSERVE_AUTHORIZATION=%s\n' "${auth}" >"${staged}"
  mv "${staged}" "${ALLOY_ENV_FILE}"
  printf '%s\n' "Wrote Alloy's ingestion credential: ${ALLOY_ENV_FILE}"
}

case "${1:-all}" in
  root) ensure_root_credentials ;;
  all)
    ensure_root_credentials
    ensure_ingestion_token
    ;;
  *) die "usage: $0 [root]" ;;
esac
