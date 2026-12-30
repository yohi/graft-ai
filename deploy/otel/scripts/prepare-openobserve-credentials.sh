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
ROOT_EMAIL=""
ROOT_PASSWORD=""

umask 077

die() {
  printf '%s\n' "$1" >&2
  exit 1
}

ensure_root_credentials() {
  if [ -s "${ROOT_ENV_FILE}" ]; then
    read_root_credentials || die "OpenObserve root credential file is malformed; nothing was changed."
    printf '%s\n' "Root credentials already exist: ${ROOT_ENV_FILE}"
    return 0
  fi
  mkdir -p "${SECRETS_DIR}" # umask 077: a new directory is private
  ROOT_EMAIL="${OPENOBSERVE_ROOT_EMAIL:-root@graft-ai.local}"
  ROOT_PASSWORD="$(openssl rand -hex 16)Aa1!"
  local staged
  staged="$(mktemp "${ROOT_ENV_FILE}.XXXXXX")"
  printf 'ZO_ROOT_USER_EMAIL=%s\nZO_ROOT_USER_PASSWORD=%s\n' \
    "${ROOT_EMAIL}" "${ROOT_PASSWORD}" >"${staged}"
  chmod 600 "${staged}"
  mv "${staged}" "${ROOT_ENV_FILE}"
  printf '%s\n' "Generated root credentials: ${ROOT_ENV_FILE}"
}

read_root_credentials() {
  [ -f "${ROOT_ENV_FILE}" ] && [ -s "${ROOT_ENV_FILE}" ] || return 1
  local line
  local email_count=0 password_count=0
  while IFS= read -r line || [ -n "${line}" ]; do
    case "${line}" in
      ZO_ROOT_USER_EMAIL=*)
        email_count=$((email_count + 1))
        ROOT_EMAIL="${line#*=}"
        ;;
      ZO_ROOT_USER_PASSWORD=*)
        password_count=$((password_count + 1))
        ROOT_PASSWORD="${line#*=}"
        ;;
      *) return 1 ;;
    esac
  done <"${ROOT_ENV_FILE}"
  [ "${email_count}" -eq 1 ] && [ "${password_count}" -eq 1 ] || return 1
  [ -n "${ROOT_EMAIL}" ] && [ -n "${ROOT_PASSWORD}" ] || return 1
  [[ "${ROOT_EMAIL}" =~ ^[^[:space:]@]+@[^[:space:]@]+$ ]] || return 1
  [[ "${ROOT_PASSWORD}" != *$'\r'* ]] || return 1
  chmod 600 "${ROOT_ENV_FILE}"
}

base64_line() {
  printf '%s' "$1" | base64 | tr -d '\n'
}

validate_token_name() {
  [[ "${TOKEN_NAME}" =~ ^[A-Za-z0-9_-]{1,256}$ ]]
}

validate_openobserve_url() {
  [[ "${OPENOBSERVE_URL}" =~ ^http://(127\.0\.0\.1|\[::1\])(:[0-9]{1,5})?$ ]] ||
    die "OPENOBSERVE_URL must be an HTTP loopback URL without credentials or a path."
}

read_existing_ingestion_credential() {
  [ -f "${ALLOY_ENV_FILE}" ] && [ -s "${ALLOY_ENV_FILE}" ] || return 1
  chmod 600 "${ALLOY_ENV_FILE}"
  local line value decoded username token encoded
  IFS= read -r line <"${ALLOY_ENV_FILE}" || return 1
  [ "$(wc -l <"${ALLOY_ENV_FILE}")" -eq 1 ] || return 1
  [[ "${line}" == OTEL_OPENOBSERVE_AUTHORIZATION=Basic\ * ]] || return 1
  value="${line#OTEL_OPENOBSERVE_AUTHORIZATION=}"
  encoded="${value#Basic }"
  decoded="$(printf '%s' "${encoded}" | base64 -d 2>/dev/null)" || return 1
  [ "$(base64_line "${decoded}")" = "${encoded}" ] || return 1
  [[ "${decoded}" == *:* ]] || return 1
  username="${decoded%%:*}"
  token="${decoded#*:}"
  [[ "${username}" =~ ^[A-Za-z0-9_-]{1,256}$ ]] || return 1
  [[ "${token}" =~ ^o2oi_[A-Za-z0-9]{32}$ ]] || return 1
  if [ -n "${OPENOBSERVE_TOKEN_NAME:-}" ] && [ "${username}" != "${TOKEN_NAME}" ]; then
    return 1
  fi
  AUTH_VALUE="${value}"
}

# HTTP status of an empty OTLP export with the given Authorization value.
ingest_status() {
  curl -q --proxy '' --noproxy '*' -s -o /dev/null -w '%{http_code}' --max-time 10 -X POST \
    -H @<(printf 'Authorization: %s\n' "$1") \
    -H 'Content-Type: application/json' \
    -d '{"resourceSpans":[]}' \
    "${OPENOBSERVE_URL}/api/${ORG}/v1/traces" || true
}

# Root-authenticated API call; the response body is returned, never printed.
root_api() {
  local root_basic response status
  root_basic="$(base64_line "${ROOT_EMAIL}:${ROOT_PASSWORD}")"
  response="$(curl -q --proxy '' --noproxy '*' -fsS --max-time 10 -w $'\n%{http_code}' \
    -H @<(printf 'Authorization: Basic %s\n' "${root_basic}") \
    -H 'Content-Type: application/json' \
    "$@")" || return
  status="${response##*$'\n'}"
  [[ "${status}" =~ ^2[0-9]{2}$ ]] || return 22
  printf '%s' "${response%$'\n'*}"
}

wait_for_openobserve() {
  local deadline=$((SECONDS + WAIT_SECONDS)) status
  while [ "${SECONDS}" -lt "${deadline}" ]; do
    if status="$(curl -q --proxy '' --noproxy '*' -sS -o /dev/null -w '%{http_code}' --max-time 2 "${OPENOBSERVE_URL}/healthz" 2>/dev/null)" &&
      [[ "${status}" =~ ^2[0-9]{2}$ ]]; then
      return 0
    fi
    [ "${SECONDS}" -lt "${deadline}" ] || die "OpenObserve is not reachable at ${OPENOBSERVE_URL}. Start it with 'make openobserve-up'."
    sleep 1
  done
  die "OpenObserve is not reachable at ${OPENOBSERVE_URL}. Start it with 'make openobserve-up'."
}

ensure_ingestion_token() {
  validate_openobserve_url
  validate_token_name || die "OPENOBSERVE_TOKEN_NAME must contain only letters, digits, hyphens, or underscores."
  wait_for_openobserve
  if [ -e "${ALLOY_ENV_FILE}" ]; then
    read_existing_ingestion_credential ||
      die "An existing Alloy credential file is malformed or names another token; the credential was not changed."
    case "$(ingest_status "${AUTH_VALUE}")" in
      200)
        printf '%s\n' "Ingestion credential is valid; nothing to do: ${ALLOY_ENV_FILE}"
        return 0
        ;;
      401 | 403)
        die "The existing Alloy ingestion credential was rejected; the credential was not changed. Verify or replace it manually after owner approval."
        ;;
      *) die "Could not verify the existing credential; nothing was changed." ;;
    esac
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

  [[ "${token}" =~ ^o2oi_[A-Za-z0-9]{32}$ ]] ||
    die "The token API returned an invalid ingestion token."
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
