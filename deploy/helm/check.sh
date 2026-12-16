#!/usr/bin/env bash
# Lints and renders the chart for 5 teams and for 50. Does not install a cluster.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
cd "$ROOT"
# shellcheck disable=SC1091
source "$HERE/versions.env"

tools_dir="${HELM_TOOLS_DIR:-$HERE/.tools}"

fetch_archive() {
  local dest="$1"
  if [[ -n "${HELM_ARCHIVE_FILE:-}" ]]; then
    cp "$HELM_ARCHIVE_FILE" "$dest"
    return
  fi
  curl -fsSL -o "$dest" "https://get.helm.sh/helm-v${HELM_VERSION}-linux-amd64.tar.gz"
}

install_helm() {
  local dest="$tools_dir/helm"
  if [[ -x "$dest" ]] && "$dest" version --short | grep -q "^v${HELM_VERSION}"; then
    return 0
  fi
  mkdir -p "$tools_dir"
  local tmp
  tmp="$(mktemp -d)"
  fetch_archive "$tmp/helm.tar.gz"
  if ! echo "${HELM_SHA256}  $tmp/helm.tar.gz" | sha256sum -c - >/dev/null 2>&1; then
    rm -rf "$tmp"
    echo "Fix: the Helm archive does not match the pinned SHA-256." >&2
    exit 1
  fi
  tar -xzf "$tmp/helm.tar.gz" -C "$tmp"
  install -m 0755 "$tmp/linux-amd64/helm" "$dest"
  rm -rf "$tmp"
}

install_helm
HELM="$HERE/.tools/helm"
CHART="$ROOT/deploy/helm/trio"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

echo "static"
node "$HERE/assert.mjs" static

node -e '
const fs = require("fs");
const lines = fs.readFileSync("trio.config.yaml", "utf8").split(/\n/);
const teams = [];
let on = false;
for (const line of lines) {
  if (line === "teams:") { on = true; continue; }
  if (!on) continue;
  if (line.startsWith("  - ")) teams.push(line.slice(4).trim());
  else break;
}
fs.writeFileSync(process.argv[1], JSON.stringify(teams));
' "$tmp/teams5.json"

region="$(awk '/^region: / { print $2; exit }' config/base.yaml)"
fifty="$(node -e 'process.stdout.write(JSON.stringify(Array.from({length:50},(_,i)=>"t"+String(i+1).padStart(2,"0"))))')"
printf '%s\n' "$fifty" > "$tmp/teams50.json"

echo "lint 5"
"$HELM" lint "$CHART"

echo "lint rejects a non-kubernetes environment"
if "$HELM" lint "$CHART" --set environment=free-box >/dev/null 2>&1; then
  echo "Fix: Helm must reject an environment other than kubernetes." >&2
  exit 1
fi

echo "template 5"
"$HELM" template trio "$CHART" > "$tmp/five.yaml"
node "$HERE/assert.mjs" render "$tmp/five.yaml" "$tmp/teams5.json" "$region"

echo "region is a value"
"$HELM" template trio "$CHART" --set provider.region=eu-west-1 > "$tmp/region.yaml"
node "$HERE/assert.mjs" render "$tmp/region.yaml" "$tmp/teams5.json" eu-west-1

echo "lint 50"
"$HELM" lint "$CHART" --set-json "teams=$fifty"

echo "template 50"
"$HELM" template trio "$CHART" --set-json "teams=$fifty" > "$tmp/fifty.yaml"
node "$HERE/assert.mjs" render "$tmp/fifty.yaml" "$tmp/teams50.json" "$region"

echo "helm ok"
