#!/usr/bin/env bash
set -eu

# Create an OpenObserve org-level ingestion token for Alloy OTel delivery.
# Ingestion tokens are scoped to ingestion endpoints (OTLP traces/metrics and
# Loki-compatible logs) and are not tied to a user account. Root credentials are
# used only for this setup step, never for normal OTel delivery.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OTEL_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
SECRETS_DIR="${OTEL_DIR}/secrets"

ROOT_EMAIL_FILE="${SECRETS_DIR}/openobserve_root_email"
ROOT_PASSWORD_FILE="${SECRETS_DIR}/openobserve_root_password"
TOKEN_FILE="${SECRETS_DIR}/openobserve_ingestion_token"
ALLOY_ENV_FILE="${SECRETS_DIR}/openobserve-alloy.env"

OPENOBSERVE_URL="${OPENOBSERVE_URL:-http://127.0.0.1:5080}"
ORG="${OPENOBSERVE_ORG:-default}"
TOKEN_NAME="${OPENOBSERVE_TOKEN_NAME:-graft-ai-alloy}"

for required in "${ROOT_EMAIL_FILE}" "${ROOT_PASSWORD_FILE}"; do
  if [ ! -s "${required}" ]; then
    printf '%s\n' "Missing or empty secret: ${required}" >&2
    exit 1
  fi
done

ROOT_EMAIL="$(cat "${ROOT_EMAIL_FILE}")"
ROOT_PASSWORD="$(cat "${ROOT_PASSWORD_FILE}")"
ROOT_BASIC="$(printf '%s:%s' "${ROOT_EMAIL}" "${ROOT_PASSWORD}" | base64 -w0)"

api_call() {
  curl -fsS "$@" 2>&1
}

extract_token_value() {
  local response="$1"
  printf '%s' "${response}" | jq -r --arg name "${TOKEN_NAME}" '.data[]? | select(.name == $name) | .token // empty'
}

ensure_ingestion_token() {
  local list_response
  if ! list_response="$(api_call "${OPENOBSERVE_URL}/api/${ORG}/ingestion-tokens" -H "Authorization: Basic ${ROOT_BASIC}")"; then
    printf '%s\n' "Failed to list ingestion tokens; check OpenObserve root credentials and URL." >&2
    return 1
  fi

  local existing_token
  existing_token="$(extract_token_value "${list_response}")"
  if [ -n "${existing_token}" ]; then
    printf '%s\n' "Reusing existing ingestion token '${TOKEN_NAME}'"
    write_token_files "${existing_token}"
    return 0
  fi

  local create_response
  create_response="$(curl -sS -X POST \
    "${OPENOBSERVE_URL}/api/${ORG}/ingestion-tokens" \
    -H "Authorization: Basic ${ROOT_BASIC}" \
    -H "Content-Type: application/json" \
    -d "{\"name\":\"${TOKEN_NAME}\",\"description\":\"graft-ai Alloy OTel delivery\"}" 2>&1)" || {
    printf '%s\n' "Ingestion-token creation failed: ${create_response}" >&2
    return 1
  }

  local token_value
  token_value="$(extract_token_value "${create_response}")"
  if [ -z "${token_value}" ]; then
    printf '%s\n' "Could not extract ingestion token from API response: ${create_response}" >&2
    return 1
  fi

  write_token_files "${token_value}"
  printf '%s\n' "Created ingestion token '${TOKEN_NAME}'"
}

write_token_files() {
  local token_value="$1"

  printf '%s\n' "${token_value}" > "${TOKEN_FILE}"
  chmod 600 "${TOKEN_FILE}"

  # Alloy reads OpenObserve backend settings from an env_file. Generate the
  # Basic auth header once so the running collector does not need the token name.
  local alloy_auth
  alloy_auth="$(printf '%s:%s' "${TOKEN_NAME}" "${token_value}" | base64 -w0)"
  {
    printf 'OTEL_OPENOBSERVE_TRACES_URL=%s/api/%s/v1/traces\n' "${OPENOBSERVE_URL}" "${ORG}"
    printf 'OTEL_OPENOBSERVE_METRICS_URL=%s/api/%s/v1/metrics\n' "${OPENOBSERVE_URL}" "${ORG}"
    printf 'OTEL_OPENOBSERVE_LOGS_URL=%s/api/%s/loki/api/v1/push\n' "${OPENOBSERVE_URL}" "${ORG}"
    printf 'OTEL_OPENOBSERVE_AUTHORIZATION=Basic %s\n' "${alloy_auth}"
  } > "${ALLOY_ENV_FILE}"
  chmod 600 "${ALLOY_ENV_FILE}"

  printf '%s\n' "Wrote ingestion token credentials to ${TOKEN_FILE} and ${ALLOY_ENV_FILE}"
}

if [ -s "${TOKEN_FILE}" ] && [ -s "${ALLOY_ENV_FILE}" ]; then
  printf '%s\n' "Ingestion token files already exist: ${TOKEN_FILE} ${ALLOY_ENV_FILE}"
  printf '%s\n' "Delete them to regenerate the OpenObserve ingestion token and Alloy env file."
  exit 0
fi

ensure_ingestion_token
