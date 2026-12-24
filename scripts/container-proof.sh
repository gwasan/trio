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
      - teams:/var/lib/trio/teams
      - $external:/opt/trio:ro
  agent:
    build:
      extra_hosts: $blocked
volumes:
  teams:
YAML
cat > "$work/dev.yaml" <<YAML
services:
  portal:
    build:
      extra_hosts: $blocked
    ports: !reset []
YAML
local_teams=$(sed -n 's/^ *TRIO_TEAMS: //p' "$local_app/deploy/stack.compose.yaml")
node -e 'console.log(JSON.stringify(Object.fromEntries(process.argv[1].split(",").map((team) => [team, `proof-${team}`]))))' \
  "$local_teams" > "$work/local-passwords.json"
{
  echo "services:"
  for service in payments-web payments-api agent portal; do
    printf '  %s:\n    build:\n      extra_hosts: %s\n' "$service" "$blocked"
  done
  cat <<YAML
    ports:
      - "127.0.0.1::8080"
    volumes:
      - $work/local-passwords.json:/run/trio/passwords.json:ro
      - teams:/var/lib/trio/teams
      - $local_app:/opt/trio:ro
volumes:
  teams:
YAML
} > "$work/apps.yaml"

echo "proof: external workspace, deploy/stack.compose.yaml"
"${stack[@]}" build --no-cache
"${stack[@]}" up -d --wait --wait-timeout 120 portal || { "${stack[@]}" logs portal >&2; exit 1; }
base="http://$("${stack[@]}" port portal 8080)"

expect_page() {
  local path=$1 needle=$2 code
  shift 2
  code=$(curl -sS --max-time 60 -o "$work/body" -w '%{http_code}' "$@" "$base$path") || code=000
  if [[ "$code" != 200 ]] || ! grep -qF -- "$needle" "$work/body"; then
    echo "Fix: $path answered $code without \"$needle\": $(head -c 300 "$work/body")" >&2
    exit 1
  fi
  echo "200 $path"
}
expect_page /health '"status":"ok"'
expect_page / 'href="/team/lookup"'
for team in ${teams//,/ }; do
  expect_page "/team/$team" 'type="password"'
  expect_page "/team/$team" "/team/$team/workspace.js" --data-urlencode "password=proof-$team"
  expect_page "/team/$team/workspace" "\"team\":\"$team\"" -u "trio:proof-$team"
done

echo "proof: the signed-in lookup workspace answers chat, select, graph, and events"
jar="$work/cookies"
json=(-b "$jar" -H "content-type: application/json")
expect_page /team/lookup "lookup workspace" -c "$jar" --data-urlencode "password=proof-lookup"
grep -q trio_lookup "$jar"
expect_page /team/lookup/workspace '"team":"lookup"' -b "$jar"
expect_page /team/lookup/workspace.js "/graph-state" -b "$jar"
expect_page /team/lookup/chat '"approve-build"' "${json[@]}" \
  --data '{"bot":"chief-of-staff","message":"Add a CSV export button"}'
select_body=$(node -e '
const { messages } = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
const card = messages.flatMap((message) => message.blocks).find((block) => block.kind === "option-card");
console.log(JSON.stringify({ bot: "chief-of-staff", cardId: card.payload.id, optionIds: ["hold"] }));
' "$work/body")
expect_page /team/lookup/select '"team":"lookup"' "${json[@]}" --data "$select_body"
expect_page /team/lookup/graph-state '"graph"' -b "$jar"
# The event stream stays open, so curl stops it after three seconds.
events=$(curl -sS -N --max-time 3 -b "$jar" "$base/team/lookup/events" 2>/dev/null) || true
[[ "$events" == *"data: ready"* ]] || { echo "Fix: /team/lookup/events sent no ready event." >&2; exit 1; }
echo "200 /team/lookup/events"

echo "proof: team data survives a new portal container"
"${stack[@]}" up -d --wait --wait-timeout 120 --force-recreate portal
base="http://$("${stack[@]}" port portal 8080)"
expect_page /team/lookup/workspace "Add a CSV export button" -b "$jar"

echo "proof: the portal refuses to start without its passwords"
mkdir -p "$work/fixtures/directory"
printf '%s\n' '{"lookup":"proof-lookup"}' > "$work/fixtures/partial.json"
refuses() {
  local file=$1 message=$2 output status=0
  output=$(timeout 60 "${stack[@]}" run --rm --no-deps -T -v "$work/fixtures:/fixtures:ro" \
    -e "TRIO_TEAM_PASSWORDS_FILE=/fixtures/$file" portal 2>&1 </dev/null) || status=$?
  if [[ "$status" -ne 1 || "$output" != *"Fix: $message"* ]]; then
    echo "Fix: the portal did not refuse $file. Exit $status: $output" >&2
    exit 1
  fi
  echo "refused $file: Fix: $message"
}
refuses absent.json "TRIO_TEAM_PASSWORDS_FILE /fixtures/absent.json does not exist."
refuses directory "TRIO_TEAM_PASSWORDS_FILE is not a file."
refuses partial.json "add a password for alerts"

# The remote is a bare repository inside the container and gh is a stand-in, so nothing reaches GitHub.
echo "proof: an approved build reaches the target repository in GitHub delivery mode"
target=gwasan/trio-demo-truecontact
cat > "$work/gh" <<SH
#!/bin/sh
case "\$1 \$2" in
  "issue create") echo https://github.com/$target/issues/1 ;;
  "pr create") echo https://github.com/$target/pull/2 ;;
  *) exit 1 ;;
esac
SH
chmod 755 "$work/gh"
cat > "$work/delivery.yaml" <<YAML
services:
  portal:
    environment:
      TRIO_DELIVERY_MODE: github
      GITHUB_TOKEN: proof-token
      GIT_CONFIG_COUNT: "1"
      GIT_CONFIG_KEY_0: url.file:///srv/remotes/.insteadOf
      GIT_CONFIG_VALUE_0: https://github.com/
    volumes:
      - $work/gh:/usr/local/bin/gh:ro
YAML
delivery=("${stack[@]}" -f "$work/delivery.yaml")
"${delivery[@]}" up -d --wait --wait-timeout 120 portal
base="http://$("${delivery[@]}" port portal 8080)"
"${delivery[@]}" exec -T -e target="$target" portal sh -eu <<'SH'
git init -q -b main /tmp/seed
cd /tmp/seed
mkdir src tests
echo 'FROM scratch' > Dockerfile
echo 'export {};' | tee src/app.ts > tests/app.test.ts
echo '{"scripts":{"test":"node --test"}}' > package.json
git add .
git -c user.name=seed -c user.email=seed@localhost commit -qm seed
git clone -q --bare /tmp/seed "/srv/remotes/$target.git"
SH
expect_page /team/lookup/chat '"approve-build"' "${json[@]}" \
  --data '{"bot":"chief-of-staff","message":"Add a receipt note"}'
select_body=$(node -e '
const { messages } = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
const card = messages.flatMap((message) => message.blocks).findLast((block) => block.kind === "option-card");
console.log(JSON.stringify({ bot: "chief-of-staff", cardId: card.payload.id, optionIds: ["approve-build"] }));
' "$work/body")
expect_page /team/lookup/select "https://github.com/$target/pull/2" "${json[@]}" --data "$select_body"
grep -qF '"status":"qa-passed"' "$work/body" || { echo "Fix: delivery did not pass QA: $(head -c 2000 "$work/body")" >&2; exit 1; }
"${delivery[@]}" exec -T portal git -C "/srv/remotes/$target.git" branch --list 'trio/lookup/*' | grep -F trio/lookup/
expect_page /team/lookup/graph-state '"path":"src"' -b "$jar"

echo "proof: the image's own gh gives git the token"
checkout="/var/lib/trio/teams/lookup/checkout/${target/\//__}"
printf 'protocol=https\nhost=github.com\n\n' \
  | "${delivery[@]}" exec -T portal env PATH=/usr/bin:/bin git -C "$checkout" credential fill \
  | grep -qx 'password=proof-token' || { echo "Fix: git got no token from gh." >&2; exit 1; }
echo "token from gh auth git-credential"

echo "proof: external workspace, deploy/compose.yaml installs from tgz/"
"${dev[@]}" build --no-cache
"${dev[@]}" up -d --wait --wait-timeout 180 || { "${dev[@]}" logs >&2; exit 1; }

echo "proof: workspace with local apps installs from tgz/"
"${apps[@]}" build --no-cache
"${apps[@]}" up -d --wait --wait-timeout 180 payments-web payments-api portal || { "${apps[@]}" logs >&2; exit 1; }
base="http://$("${apps[@]}" port portal 8080)"
expect_page / 'href="/payments"'
expect_page /team/payments 'href="/payments"' --data-urlencode "password=proof-payments"
expect_page /team/payments/workspace '"team":"payments"' -u "trio:proof-payments"
expect_page /team/payments/chat '"approve-build"' -u "trio:proof-payments" -H "content-type: application/json" \
  --data '{"bot":"chief-of-staff","message":"Add a CSV export button"}'
docker image ls --format 'image size: {{.Repository}} {{.Size}}' | grep -E "trio-proof-$$-.*portal"

echo "container proof: ok"
