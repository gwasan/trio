#!/usr/bin/env bash
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d)
runner=$(mktemp -d)
app=$(mktemp -d)
cleanup() {
  rm -rf "$work" "$runner" "$app"
}
trap cleanup EXIT

cd "$root"
node scripts/build-dist.js
echo "command: pnpm pack --pack-destination $work"
pnpm pack --pack-destination "$work"
tarball=$(find "$work" -name '*.tgz' -print)
echo "tarball: $tarball"

cd "$runner"
printf '%s\n' '{"name":"trio-runner","private":true}' > package.json
echo "command: pnpm add $tarball"
pnpm add "$tarball"

echo "command: create-trio $app"
pnpm exec create-trio "$app"

echo "command: trio add team payments"
pnpm exec trio add team payments --dir "$app"

cd "$app"
node --input-type=module -e 'import { readFileSync, writeFileSync } from "node:fs"; const pkg = JSON.parse(readFileSync("package.json", "utf8")); delete pkg.dependencies.trio; writeFileSync("package.json", JSON.stringify(pkg, null, 2) + "\n");'
echo "command: pnpm add -w $tarball"
pnpm add -w "$tarball"
if [[ -x "$root/.venv/bin/check-jsonschema" ]]; then
  export TRIO_JSONSCHEMA_BIN="$root/.venv/bin/check-jsonschema"
fi
echo "command: trio check"
pnpm exec trio check
echo "adopt: ok"
