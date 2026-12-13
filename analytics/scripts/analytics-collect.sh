#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
analytics_dir="$(cd -- "$script_dir/.." && pwd)"
lock_dir="${XDG_RUNTIME_DIR:-${HOME:?}/.cache}"

mkdir -p -- "$lock_dir"
exec 9>"$lock_dir/graft-ai-analytics-collect.lock"
if ! flock -n 9; then
  printf '%s\n' 'Analytics collection is already running.' >&2
  exit 0
fi

cd -- "$analytics_dir"
exec timeout --signal=TERM 20m npm run cli -- collect
