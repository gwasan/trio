#!/usr/bin/env bash
# Builds and boots the containers of freshly generated workspaces from release tarballs.
# GitHub does not resolve inside any image build here, so trio can only come from tgz/.
# Usage: bash scripts/container-proof.sh [tarball-dir] [owner/repo]. Needs Docker. Uses no cloud account.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d)
external="$work/external"
target=${2:-${TRIO_PROOF_TARGET_REPO:-example-owner/example-product}}
local_app="$work/local"
teams="team-a,team-b,team-c,operations,architecture,platform-team"
export COMPOSE_PARALLEL_LIMIT=1
unset TRIO_GATE_PACK AWS_REGION AWS_DEFAULT_REGION TRIO_REGION TRIO_MODEL

stack=(docker compose -p "trio-proof-$$-stack" -f "$external/deploy/stack.compose.yaml" -f "$work/stack.yaml")
dev=(docker compose -p "trio-proof-$$-dev" -f "$external/deploy/compose.yaml" -f "$work/dev.yaml")
apps=(docker compose -p "trio-proof-$$-apps" -f "$local_app/deploy/stack.compose.yaml" -f "$work/apps.yaml")

mock_pid=""
cleanup() {
  if [[ -n "$mock_pid" ]]; then kill "$mock_pid" >/dev/null 2>&1 || true; fi
  "${stack[@]}" down -v --remove-orphans --rmi local >/dev/null 2>&1 || true
  "${dev[@]}" down -v --remove-orphans --rmi local >/dev/null 2>&1 || true
  "${apps[@]}" down -v --remove-orphans --rmi local >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT

df_bin=${TRIO_DF:-df}
inode_use=$("$df_bin" -i / | awk 'NR==2 {gsub("%","",$5); print $5}')
disk_use=$("$df_bin" -P / | awk 'NR==2 {gsub("%","",$5); print $5}')
if [[ "$inode_use" -gt 85 || "$disk_use" -gt 85 ]]; then
  echo "Fix: root inode use is ${inode_use}%, root disk use is ${disk_use}%. Refusing to start the build when either is above 85%." >&2
  exit 1
fi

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

"$trio" init "$external" --teams "$teams" --target-repo "$target" \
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
      - proof-data:/var/lib/trio
      - teams:/var/lib/trio/teams
      - $external:/opt/trio:ro
  agent:
    build:
      extra_hosts: $blocked
volumes:
  proof-data:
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
      - proof-data:/var/lib/trio
      - teams:/var/lib/trio/teams
      - $local_app:/opt/trio:ro
volumes:
  proof-data:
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
expect_page / 'href="/team/team-a"'
for team in ${teams//,/ }; do
  expect_page "/team/$team" 'type="password"'
  expect_page "/team/$team" "/team/$team/workspace.js" --data-urlencode "password=proof-$team"
  expect_page "/team/$team/workspace" "\"team\":\"$team\"" -u "trio:proof-$team"
done

echo "proof: the signed-in team-a workspace answers chat, select, graph, and events"
jar="$work/cookies"
json=(-b "$jar" -H "content-type: application/json")
expect_page /team/team-a "team-a workspace" -c "$jar" --data-urlencode "password=proof-team-a"
grep -q trio_team-a "$jar"
expect_page /team/team-a/workspace '"team":"team-a"' -b "$jar"
expect_page /team/team-a/workspace.js "/graph-state" -b "$jar"
expect_page /team/team-a/chat '"skip-slot"' "${json[@]}" \
  --data '{"bot":"chief-of-staff","message":"Add a CSV export button"}'
select_body=$(node -e '
const { messages } = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
const card = messages.flatMap((message) => message.blocks).findLast((block) => block.kind === "option-card");
console.log(JSON.stringify({ bot: "chief-of-staff", cardId: card.payload.id, optionIds: ["skip-slot"] }));
' "$work/body")
expect_page /team/team-a/select '"approve-build"' "${json[@]}" --data "$select_body"
select_body=$(node -e '
const { messages } = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
const card = messages.flatMap((message) => message.blocks).findLast((block) => block.kind === "option-card");
console.log(JSON.stringify({ bot: "chief-of-staff", cardId: card.payload.id, optionIds: ["hold"] }));
' "$work/body")
expect_page /team/team-a/select '"team":"team-a"' "${json[@]}" --data "$select_body"
expect_page /team/team-a/graph-state '"graph"' -b "$jar"
# The event stream stays open, so curl stops it after three seconds.
events=$(curl -sS -N --max-time 3 -b "$jar" "$base/team/team-a/events" 2>/dev/null) || true
[[ "$events" == *"data: ready"* ]] || { echo "Fix: /team/team-a/events sent no ready event." >&2; exit 1; }
echo "200 /team/team-a/events"

echo "proof: team data survives a new portal container"
"${stack[@]}" up -d --wait --wait-timeout 120 --force-recreate portal
base="http://$("${stack[@]}" port portal 8080)"
expect_page /team/team-a/workspace "Add a CSV export button" -b "$jar"

echo "proof: the portal refuses to start without its passwords"
mkdir -p "$work/fixtures/directory"
printf '%s\n' '{"team-a":"proof-team-a"}' > "$work/fixtures/partial.json"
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
refuses partial.json "add a password for architecture"

# The remote is a bare repository inside the container and gh is a stand-in, so nothing reaches GitHub.
# A local OpenAI-compatible mock proves model-driven generation inside the deployed portal.
echo "proof: an approved build reaches the target repository in GitHub delivery mode"
cat > "$work/mock-model.mjs" <<'EOF'
import { createServer } from "node:http";

const manifest = JSON.stringify({
  files: [
    {
      path: "openapi.json",
      content: JSON.stringify({
        openapi: "3.0.3",
        info: { title: "Example app", version: "1.0.0" },
        paths: {
          "/health": {
            get: {
              responses: {
                "200": { description: "Service is healthy" },
              },
            },
          },
        },
      }) + "\n",
    },
    {
      path: "src/generated-proof.js",
      content: "export const generated = true;\n",
    },
    {
      path: "package.json",
      content: '{"scripts":{"test":"node --test","start":"node server.js"}}\n',
    },
    {
      path: "server.js",
      content: 'const { createServer } = require("node:http");\nconst port = Number(process.env.PORT || 3000);\ncreateServer((req, res) => {\n  if (req.url === "/health") {\n    res.writeHead(200, { "content-type": "application/json" });\n    res.end(JSON.stringify({ status: "ok" }));\n    return;\n  }\n  res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });\n  res.end("team-a");\n}).listen(port, "0.0.0.0");\n',
    },
    {
      path: "tests/generated-proof.test.js",
      content: 'const assert = require("node:assert/strict");\nconst { test } = require("node:test");\ntest("generated proof", () => { assert.equal(true, true); });\n',
    },
    {
      path: "Dockerfile",
      content: "FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nUSER node\nHEALTHCHECK CMD node -e \"fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then((r)=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))\"\nCMD [\"node\", \"server.js\"]\n",
    },
  ],
  summary: "Add a generated proof file, tests, and keep the Dockerfile.",
  testCommand: "node --test",
  dockerfilePath: "Dockerfile",
});
const chat = JSON.stringify({
  reply: "Team-a can add the requested change.",
  options: [
    { id: "approve-build", label: "Approve and build", detail: "Recommended." },
    { id: "adjust-scope", label: "Adjust scope", detail: "Narrow the request." },
    { id: "hold", label: "Hold", detail: "Save the plan without starting work." },
  ],
});

function messageText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => (typeof part === "string" ? part : typeof part?.text === "string" ? part.text : "")).join("\n");
}

function conversationText(messages) {
  return (Array.isArray(messages) ? messages : []).map((message) => messageText(message?.content)).join("\n");
}

function toolNames(tools) {
  return (Array.isArray(tools) ? tools : []).map((tool) => tool?.function?.name ?? tool?.name ?? "");
}

function alreadyWrote(messages) {
  return (Array.isArray(messages) ? messages : []).some((message) => message?.role === "tool" || Array.isArray(message?.tool_calls));
}

function writeCalls(tools) {
  const names = toolNames(tools);
  const checkout = process.env.PROOF_CHECKOUT || "";
  const opencode = names.includes("write");
  if (!opencode && !names.includes("write_file")) return [];
  return JSON.parse(manifest).files.map((file, index) => ({
    index,
    id: "call_proof_write_" + index,
    type: "function",
    function: {
      name: opencode ? "write" : "write_file",
      arguments: JSON.stringify(
        opencode
          ? { filePath: checkout + "/" + file.path, content: file.content }
          : { path: file.path, content: file.content },
      ),
    },
  }));
}

function sendJson(res, payload) {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify(payload));
}

function sendStream(res, delta, finish) {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
  const base = { id: "chatcmpl-proof", object: "chat.completion.chunk", created: 0, model: "proof-model" };
  res.write("data: " + JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: null }] }) + "\n\n");
  res.write("data: " + JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: finish }] }) + "\n\n");
  res.write("data: [DONE]\n\n");
  res.end();
}

const server = createServer((req, res) => {
  const chunks = [];
  req.on("data", (chunk) => chunks.push(chunk));
  req.on("end", () => {
    let body = {};
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      body = {};
    }
    const messages = Array.isArray(body?.messages) ? body.messages : [];
    const engineer = conversationText(messages).includes("You are the Trio Engineer");
    const stream = body?.stream === true;
    const toolCalls = engineer && !alreadyWrote(messages) ? writeCalls(body?.tools) : [];
    if (toolCalls.length > 0) {
      if (stream) {
        sendStream(res, { role: "assistant", tool_calls: toolCalls }, "tool_calls");
        return;
      }
      sendJson(res, { choices: [{ index: 0, message: { role: "assistant", content: null, tool_calls: toolCalls }, finish_reason: "tool_calls" }] });
      return;
    }
    const text = engineer ? (toolNames(body?.tools).length > 0 ? "Wrote the generated proof files." : manifest) : chat;
    if (stream) {
      sendStream(res, { role: "assistant", content: text }, "stop");
      return;
    }
    sendJson(res, { choices: [{ message: { content: text } }] });
  });
});
server.listen(0, "0.0.0.0", () => {
  const address = server.address();
  process.stdout.write(String(typeof address === "object" && address !== null ? address.port : ""));
});
EOF
PROOF_CHECKOUT="/var/lib/trio/teams/team-a/checkout/${target/\//__}" node "$work/mock-model.mjs" > "$work/mock.port" &
mock_pid=$!
for _ in 1 2 3 4 5 6 7 8 9 10; do
  [[ -s "$work/mock.port" ]] && break
  sleep 0.1
done
mock_port=$(cat "$work/mock.port")
[[ "$mock_port" =~ ^[0-9]+$ ]] || { echo "Fix: the mock model server did not start." >&2; exit 1; }
cat > "$work/gh" <<SH
#!/bin/sh
case "\$1 \$2" in
  "issue create") echo https://github.com/$target/issues/1 ;;
  "issue list") echo '[]' ;;
  "pr create") echo https://github.com/$target/pull/2 ;;
  *) exit 1 ;;
esac
SH
chmod 755 "$work/gh"
cat > "$work/delivery.yaml" <<YAML
services:
  portal:
    extra_hosts:
      - "host.docker.internal:host-gateway"
    environment:
      TRIO_DELIVERY_MODE: github
      GITHUB_TOKEN: proof-token
      TRIO_PROVIDER: openai-compatible
      TRIO_BASE_URL: http://host.docker.internal:$mock_port
      TRIO_MODEL: proof-model
      TRIO_API_KEY: proof-key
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
seed=$(mktemp -d)
git init -q -b main "$seed"
cd "$seed"
mkdir src tests
printf '%s\n' 'FROM scratch' 'USER 65534' 'HEALTHCHECK CMD true' 'CMD ["true"]' > Dockerfile
echo 'export {};' > src/app.ts
printf '%s\n' 'const { test } = require("node:test");' 'test("seed", () => {});' > tests/app.test.js
echo '{"scripts":{"test":"node --test","start":"node server.js"}}' > package.json
printf '%s\n' 'const { createServer } = require("node:http");' 'const port = Number(process.env.PORT || 3000);' 'createServer((req, res) => { res.writeHead(200); res.end(req.url === "/health" ? "ok" : "home"); }).listen(port);' > server.js
git add .
git -c user.name=seed -c user.email=seed@localhost commit -qm seed
git clone -q --bare "$seed" "/srv/remotes/$target.git"
SH
expect_page /team/team-a/chat '"approve-build"' "${json[@]}" \
  --data '{"bot":"chief-of-staff","message":"Add a receipt note"}'
select_body=$(node -e '
const { messages } = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
const card = messages.flatMap((message) => message.blocks).findLast((block) => block.kind === "option-card");
console.log(JSON.stringify({ bot: "chief-of-staff", cardId: card.payload.id, optionIds: ["approve-build"] }));
' "$work/body")
expect_page /team/team-a/select "https://github.com/$target/pull/2" "${json[@]}" --data "$select_body"
grep -qF '"status":"qa-passed"' "$work/body" || { echo "Fix: delivery did not pass QA: $(head -c 2000 "$work/body")" >&2; exit 1; }
branch=$("${delivery[@]}" exec -T portal git -C "/srv/remotes/$target.git" branch --list 'trio/team-a/*' | awk '{print $NF}')
[[ "$branch" == trio/team-a/* ]] || { echo "Fix: delivery did not publish a team-a branch." >&2; exit 1; }
"${delivery[@]}" exec -T portal git -C "/srv/remotes/$target.git" cat-file -e "$branch:src/generated-proof.js" \
  || { echo "Fix: the approved build did not commit generated product code." >&2; exit 1; }
"${delivery[@]}" exec -T portal git -C "/srv/remotes/$target.git" cat-file -e "$branch:Dockerfile" \
  || { echo "Fix: the approved build did not commit a Dockerfile." >&2; exit 1; }
expect_page /team/team-a/graph-state '"title":"GET /health"' -b "$jar"

echo "proof: the image's own gh gives git the token"
checkout="/var/lib/trio/teams/team-a/checkout/${target/\//__}"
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
expect_page /team/payments/chat '"skip-slot"' -u "trio:proof-payments" -H "content-type: application/json" \
  --data '{"bot":"chief-of-staff","message":"Add a CSV export button"}'
select_body=$(node -e '
const { messages } = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
const card = messages.flatMap((message) => message.blocks).findLast((block) => block.kind === "option-card");
console.log(JSON.stringify({ bot: "chief-of-staff", cardId: card.payload.id, optionIds: ["skip-slot"] }));
' "$work/body")
expect_page /team/payments/select '"approve-build"' -u "trio:proof-payments" -H "content-type: application/json" --data "$select_body"
docker image ls --format 'image size: {{.Repository}} {{.Size}}' | grep -E "trio-proof-$$-.*portal"

echo "container proof: ok"
