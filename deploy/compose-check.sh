#!/usr/bin/env bash
# Starts the local stack with the fake provider and checks every health endpoint.
# Does not call a model host. TRIO_STACK_TIMEOUT bounds the wait, in seconds.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

limit="${TRIO_STACK_TIMEOUT:-600}"
project="trio-stack-$$"
cleanup() {
  docker compose -p "$project" -f deploy/compose.yaml down -v --remove-orphans >/dev/null 2>&1 || true
}
trap cleanup EXIT

unset TRIO_MODEL TRIO_BASE_URL TRIO_API_KEY TRIO_API_KEY_ENV TRIO_PROVIDER_PATH \
  TRIO_PROVIDER_HEADERS TRIO_ENVIRONMENT TRIO_REGION AWS_REGION || true
export TRIO_PROVIDER=fake

up_status=0
timeout -k 10 "$limit" nice docker compose -p "$project" -f deploy/compose.yaml up -d --build --wait || up_status=$?
if [[ "$up_status" -ne 0 ]]; then
  docker compose -p "$project" -f deploy/compose.yaml ps >&2 || true
  if [[ "$up_status" -eq 124 ]]; then
    echo "Fix: the local stack did not become healthy within ${limit}s." >&2
  else
    echo "Fix: the local stack did not become healthy." >&2
  fi
  exit "$up_status"
fi

node deploy/runtime/check-health.mjs
