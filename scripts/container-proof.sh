#!/usr/bin/env bash
# Builds and boots the containers of freshly generated workspaces from release tarballs.
# GitHub does not resolve inside any image build here, so trio can only come from tgz/.
# Usage: bash scripts/container-proof.sh [tarball-dir]. Needs Docker. Uses no cloud account.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d)
external="$work/external"
local_app="$work/local"
teams="lookup,verification,alerts,operations,architecture,compliance-sre"
export COMPOSE_PARALLEL_LIMIT=1
unset TRIO_GATE_PACK AWS_REGION AWS_DEFAULT_REGION TRIO_REGION TRIO_MODEL

stack=(docker compose -p "trio-proof-$$-stack" -f "$external/deploy/stack.compose.yaml" -f "$work/stack.yaml")
dev=(docker compose -p "trio-proof-$$-dev" -f "$external/deploy/compose.yaml" -f "$work/dev.yaml")
apps=(docker compose -p "trio-proof-$$-apps" -f "$local_app/deploy/stack.compose.yaml" -f "$work/apps.yaml")

cleanup() {
  "${stack[@]}" down -v --remove-orphans --rmi local >/dev/null 2>&1 || true
  "${dev[@]}" down -v --remove-orphans --rmi local >/dev/null 2>&1 || true
  "${apps[@]}" down -v --remove-orphans --rmi local >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT

version=$(node -p 'require(process.argv[1]).version' "$root/package.json")
if [[ -n "${1:-}" ]]; then
  tgz=$(cd "$1" && pwd)
else
  tgz="$work/tgz"
  (cd "$root" && node scripts/build-dist.js && node --experimental-strip-types scripts/pack-release.ts "$tgz")
fi

mkdir "$work/runner"
printf '%s\n' '{"name":"trio-runner","private":true}' > "$work/runner/package.json"
(cd "$work/runner" && pnpm add "$tgz/trio-$version.tgz")
trio="$work/runner/node_modules/.bin/trio"

"$trio" init "$external" --teams "$teams" --target-repo gwasan/trio-demo-truecontact \
  --tgz-dir "$tgz" --app external-proof --git-url https://github.com/example/external-proof.git
"$trio" init "$local_app" --tgz-dir "$tgz" --app local-proof --git-url https://github.com/example/local-proof.git
"$trio" add team payments --dir "$local_app" --web-stack nextjs --api-stack nestjs
for app in "$external" "$local_app"; do
  (cd "$app" && TRIO_HOST=trio.localhost node deploy/render-stack.mjs)
done

blocked='["github.com:127.0.0.1", "api.github.com:127.0.0.1", "codeload.github.com:127.0.0.1", "objects.githubusercontent.com:127.0.0.1", "release-assets.githubusercontent.com:127.0.0.1"]'
mkdir "$work/teams"
node -e 'console.log(JSON.stringify(Object.fromEntries(process.argv[1].split(",").map((team) => [team, `proof-${team}`]))))' \
  "$teams" > "$work/passwords.json"
cat > "$work/stack.yaml" <<YAML
services:
  portal:
    build:
      extra_hosts: $blocked
    ports:
      - "127.0.0.1::8080"
    volumes:
      - $work/passwords.json:/run/trio/passwords.json:ro
      - $work/teams:/var/lib/trio/teams
      - $external:/opt/trio
  agent:
    build:
      extra_hosts: $blocked
YAML
cat > "$work/dev.yaml" <<YAML
services:
  portal:
    build:
      extra_hosts: $blocked
    ports: !reset []
YAML
{
  echo "services:"
  for service in payments-web payments-api portal agent; do
    printf '  %s:\n    build:\n      extra_hosts: %s\n' "$service" "$blocked"
  done
} > "$work/apps.yaml"

echo "proof: external workspace, deploy/stack.compose.yaml"
"${stack[@]}" build --no-cache
"${stack[@]}" up -d --wait --wait-timeout 120 portal || { "${stack[@]}" logs portal >&2; exit 1; }
base="http://$("${stack[@]}" port portal 8080)"

expect_page() {
  local path=$1 needle=$2 code
  shift 2
  code=$(curl -sS -o "$work/body" -w '%{http_code}' "$@" "$base$path") || code=000
  if [[ "$code" != 200 ]] || ! grep -qF -- "$needle" "$work/body"; then
    echo "Fix: $path answered $code without \"$needle\"." >&2
    "${stack[@]}" logs portal >&2
    exit 1
  fi
  echo "200 $path"
}
expect_page /health '"status":"ok"'
for team in ${teams//,/ }; do
  expect_page "/team/$team" "$team team login"
  expect_page "/team/$team" "Signed in to $team." --data-urlencode "password=proof-$team"
done

echo "proof: the portal refuses to start without its passwords"
mkdir -p "$work/fixtures/directory"
printf '%s\n' '{"lookup":"proof-lookup"}' > "$work/fixtures/partial.json"
refuses() {
  local file=$1 message=$2 output status=0
  # No stdin: from a terminal, compose run under timeout is stopped for reading it and never returns.
  output=$(timeout 60 "${stack[@]}" run --rm --no-deps -T -v "$work/fixtures:/fixtures:ro" \
    -e "TRIO_TEAM_PASSWORDS_FILE=/fixtures/$file" portal 2>&1 </dev/null) || status=$?
  if [[ "$status" -ne 1 || "$output" != *"Fix: $message"* ]]; then
    echo "Fix: the portal did not refuse $file. Exit $status: $output" >&2
    exit 1
  fi
  echo "refused $file: Fix: $message"
}
refuses absent.json "TRIO_TEAM_PASSWORDS_FILE does not exist."
refuses directory "TRIO_TEAM_PASSWORDS_FILE is not a file."
refuses partial.json "add a password for alerts"

echo "proof: external workspace, deploy/compose.yaml installs from tgz/"
"${dev[@]}" build --no-cache
"${dev[@]}" up -d --wait --wait-timeout 180 || { "${dev[@]}" logs >&2; exit 1; }

echo "proof: workspace with local apps installs from tgz/"
"${apps[@]}" build --no-cache
"${apps[@]}" up -d --wait --wait-timeout 180 payments-web payments-api || { "${apps[@]}" logs >&2; exit 1; }

echo "container proof: ok"
