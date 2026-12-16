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
# One registry login at a time. Five parallel metadata fetches get HTTP 429 from Docker Hub.
export COMPOSE_PARALLEL_LIMIT=1

retry_sleep="${TRIO_COMPOSE_RETRY_SLEEP:-20}"
max_attempts="${TRIO_COMPOSE_ATTEMPTS:-4}"
attempt=1
up_status=1
while [[ "$attempt" -le "$max_attempts" ]]; do
  log="$(mktemp)"
  up_status=0
  timeout -k 10 "$limit" nice docker compose -p "$project" -f deploy/compose.yaml up -d --build --wait >"$log" 2>&1 || up_status=$?
  cat "$log" >&2
  if [[ "$up_status" -eq 0 ]]; then
    rm -f "$log"
    break
  fi
  # A rate limit is worth another try. A timeout or any other failure is not.
  if [[ "$up_status" -ne 124 ]] && grep -qE '429 Too Many Requests|failed to fetch oauth token' "$log" && [[ "$attempt" -lt "$max_attempts" ]]; then
    rm -f "$log"
    sleep "$retry_sleep"
    attempt=$((attempt + 1))
    continue
  fi
  rm -f "$log"
  docker compose -p "$project" -f deploy/compose.yaml ps >&2 || true
  if [[ "$up_status" -eq 124 ]]; then
    echo "Fix: the local stack did not become healthy within ${limit}s." >&2
  else
    echo "Fix: the local stack did not become healthy." >&2
  fi
  exit "$up_status"
done

node deploy/runtime/check-health.mjs
