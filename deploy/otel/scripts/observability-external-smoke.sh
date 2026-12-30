#!/usr/bin/env bash
set +x
set -euo pipefail

external_url="${OTEL_SMOKE_EXTERNAL_URL:-}"
if ! node -e '
  try {
    const url = new URL(process.argv[1]);
    if (
      url.protocol !== "https:" ||
      !url.hostname ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      /[*{}\[\],]/.test(url.href)
    ) process.exit(1);
  } catch {
    process.exit(1);
  }
' "${external_url}" >/dev/null 2>&1; then
  printf '%s\n' 'Set OTEL_SMOKE_EXTERNAL_URL to an HTTPS OTel endpoint before running external smoke.' >&2
  exit 2
fi

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "${script_dir}/../../.." && pwd)"
payload_dir="$(mktemp -d "${TMPDIR:-/tmp}/graft-ai-otel-acceptance.XXXXXX")"
payload_file="${payload_dir}/payload.pb"
cleanup() {
  rm -f -- "${payload_file}"
  rmdir -- "${payload_dir}" 2>/dev/null || true
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
umask 077

payload_summary="$(
  cd "${repo_root}/deploy/otel/alloy"
  GOTOOLCHAIN=local GOPROXY=off GOSUMDB=off go run ./cmd/otel-acceptance \
    --output "${payload_file}"
)"
trace_id="$(sed -n 's/^trace_id=//p' <<<"${payload_summary}")"
if [[ ! "${trace_id}" =~ ^[0-9a-f]{32}$ ]]; then
  printf '%s\n' 'Synthetic Protobuf generation failed; no request sent.' >&2
  exit 1
fi
chmod 600 "${payload_file}"

printf '%s\n' 'Enter Cloudflare Access service token and OTLP receiver bearer token (input hidden).'
read -r -s -p 'CF-Access-Client-Id: ' access_id
printf '\n'
read -r -s -p 'CF-Access-Client-Secret: ' access_secret
printf '\n'
read -r -s -p 'Authorization Bearer token: ' bearer_token
printf '\n'
if [[ -z "${access_id}" || -z "${access_secret}" || -z "${bearer_token}" ||
  "${access_id}" == *$'\r'* || "${access_secret}" == *$'\r'* ||
  "${bearer_token}" == *$'\r'* ]]; then
  unset access_id access_secret bearer_token
  printf '%s\n' 'An input was empty or contained a line break; no request sent.' >&2
  exit 2
fi

printf '%s\n' 'Sending one synthetic Protobuf trace; response headers and body are suppressed.'
set +e
status="$(
  printf 'CF-Access-Client-Id: %s\nCF-Access-Client-Secret: %s\nAuthorization: Bearer %s\nContent-Type: application/x-protobuf\n' \
    "${access_id}" "${access_secret}" "${bearer_token}" |
    curl -q --silent --max-time 30 --output /dev/null \
      --write-out '%{http_code}' --request POST --header @- \
      --proxy '' --noproxy '*' --globoff --proto '=https' \
      --data-binary "@${payload_file}" "${external_url}"
)"
curl_status=$?
set -e
unset access_id access_secret bearer_token

if [ "${curl_status}" -ne 0 ]; then
  printf 'External ingress request failed (curl exit %s); no response data was displayed.\n' "${curl_status}" >&2
  exit "${curl_status}"
fi
printf 'Synthetic trace %s ingress HTTP status: %s\n' "${trace_id}" "${status}"
if [[ "${status}" =~ ^2[0-9][0-9]$ ]]; then
  printf '%s\n' 'Ingress receipt only; backend delivery and canary non-persistence remain UNVERIFIED by this external command.'
else
  printf '%s\n' 'External ingress was not confirmed; no settings were changed.' >&2
  exit 1
fi
