#!/usr/bin/env bash
# trio deploy aws  ->  deploy/aws/trio-deploy.sh deploy
# trio deploy smoke -> deploy/aws/trio-deploy.sh smoke
# trio destroy aws ->  deploy/aws/trio-deploy.sh destroy
# See cli-wiring.txt. This script does not print team passwords or secret values.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
cd "$HERE"

usage() {
  echo "Fix: use deploy, smoke, or destroy. Example: bash deploy/aws/trio-deploy.sh deploy" >&2
  exit 2
}

cmd="${1:-}"
if [[ "$cmd" != "deploy" && "$cmd" != "destroy" && "$cmd" != "smoke" ]]; then
  usage
fi
shift

CONFIG="${TRIO_CONFIG:-$ROOT/trio.config.yaml}"
BASE_URL="${TRIO_SMOKE_BASE:-}"
YES=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --yes)
      YES=1
      shift
      ;;
    --config)
      if [[ $# -lt 2 ]]; then
        echo "Fix: --config needs a path." >&2
        exit 2
      fi
      CONFIG="$2"
      shift 2
      ;;
    --base-url)
      if [[ $# -lt 2 ]]; then
        echo "Fix: --base-url needs a URL." >&2
        exit 2
      fi
      BASE_URL="$2"
      shift 2
      ;;
    *)
      echo "Fix: unknown argument $1" >&2
      exit 2
      ;;
  esac
done

STATE="${TRIO_STATE_FILE:-$HERE/terraform.tfstate}"

if [[ "$cmd" == "destroy" && ! -f "$STATE" && ! -f "$HERE/backend.s3.tf" ]]; then
  echo "No local state and no backend.s3.tf. Nothing to destroy."
  exit 0
fi

if [[ "$cmd" == "destroy" ]]; then
  tty=0
  if [[ -t 0 ]]; then tty=1; fi
  answer=""
  if [[ "$YES" != 1 && "$tty" == 1 ]]; then
    printf '%s\n' "Type yes to destroy."
    IFS= read -r answer || answer=""
  fi
  if ! printf '%s' "$answer" | node "$HERE/destroy-confirm.mjs" --yes "$YES" --tty "$tty"; then
    exit 1
  fi
fi

if [[ ! -f "$CONFIG" ]]; then
  echo "Fix: $CONFIG does not exist. Set TRIO_CONFIG or pass --config." >&2
  exit 1
fi

run_smoke() {
  local base="$1"
  local attempts="${TRIO_SMOKE_ATTEMPTS:-60}"
  local interval="${TRIO_SMOKE_INTERVAL:-10}"
  local log attempt ok
  log="$(mktemp)"
  ok=0
  for ((attempt = 1; attempt <= attempts; attempt++)); do
    if node "$HERE/smoke-run.mjs" --config "$CONFIG" --base-url "$base" >"$log" 2>&1; then
      ok=1
      break
    fi
    if ((attempt < attempts)); then
      sleep "$interval"
    fi
  done
  cat "$log"
  rm -f "$log"
  if ((ok == 0)); then
    echo "Fix: the smoke test failed." >&2
    exit 1
  fi
  echo "smoke: ok"
}

if [[ "$cmd" == "smoke" && -n "$BASE_URL" ]]; then
  run_smoke "$BASE_URL"
  exit 0
fi

if [[ "$cmd" == "deploy" ]]; then
  node "$HERE/git-preflight.mjs" "$CONFIG"
fi

GENERATED="${TRIO_GENERATED_DIR:-$HERE/.generated}"
mkdir -p "$GENERATED"
export TRIO_TFVARS="$GENERATED/terraform.tfvars.json"
node "$HERE/read-config.mjs" "$CONFIG" > "$TRIO_TFVARS"

if [[ "$cmd" == "deploy" ]]; then
  node --input-type=module -e '
import { readFileSync } from "node:fs";
import { shapeProblems } from "'"$ROOT"'/template/app/deploy/app-stack.mjs";
const config = JSON.parse(readFileSync(process.env.TRIO_TFVARS, "utf8"));
const problems = shapeProblems(config);
if (problems.length > 0) {
  for (const problem of problems) console.error(problem);
  process.exit(1);
}
'
  node "$HERE/aws-credentials.mjs"
fi

if [[ -n "${TRIO_TOFU:-}" ]]; then
  TOFU="$TRIO_TOFU"
else
  # shellcheck disable=SC1091
  source "$HERE/install-tools.sh"
  install_aws_tools
fi

mkdir -p "$(dirname "$STATE")"
"$TOFU" init -input=false -no-color

if [[ "$cmd" == "deploy" ]]; then
  stop="$(node -e 'const fs=require("fs"); const config=JSON.parse(fs.readFileSync(process.env.TRIO_TFVARS,"utf8")); process.stdout.write(String(config.auto_stop ?? ""))')"
  if [[ -n "$stop" ]]; then
    echo "The instance stops on this UTC schedule: $stop"
  else
    echo "Auto-stop is disabled. The instance keeps running until you destroy it."
  fi
  echo "Applying. This creates billable resources: one t4g.medium and its 30 GB disk."
  "$TOFU" apply -input=false -auto-approve -lock-timeout=30s -state="$STATE" -var-file="$TRIO_TFVARS" -no-color
  echo
  echo "Passwords were not printed. Run one password_commands entry to read a single team password."
  echo "Then run: pnpm exec trio deploy smoke"
  exit 0
fi

if [[ "$cmd" == "smoke" ]]; then
  if [[ ! -f "$STATE" && ! -f "$HERE/backend.s3.tf" ]]; then
    echo "Fix: deploy first, or pass --base-url." >&2
    exit 1
  fi
  host="$("$TOFU" output -state="$STATE" -raw hostname)"
  if [[ -z "$host" || "$host" == "null" ]]; then
    echo "Fix: deploy did not publish a hostname." >&2
    exit 1
  fi
  run_smoke "https://${host}"
  exit 0
fi

app="$(node -e 'const fs=require("fs"); process.stdout.write(JSON.parse(fs.readFileSync(process.env.TRIO_TFVARS,"utf8")).app_name)')"
echo "Destroying $app. This deletes the instance, disk, elastic IP, secrets, log group, and schedule."
"$TOFU" destroy -input=false -auto-approve -lock-timeout=30s -state="$STATE" -var-file="$TRIO_TFVARS" -no-color
rm -f "${STATE}.backup" "$HERE/terraform.tfstate.backup"
echo "Destroy finished. A stopped instance is not enough: destroy is what leaves nothing billable."
