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

whole_number() {
  [[ "$1" =~ ^(0|[1-9][0-9]*)$ ]]
}

run_smoke() {
  local base="$1"
  local attempts="${TRIO_SMOKE_ATTEMPTS:-120}"
  local interval="${TRIO_SMOKE_INTERVAL:-10}"
  local limit="${TRIO_SMOKE_TIMEOUT:-1200}"
  if ! whole_number "$attempts" || ((attempts < 1)) || ! whole_number "$interval" || ! whole_number "$limit" || ((limit < 1)); then
    echo "Fix: TRIO_SMOKE_ATTEMPTS, TRIO_SMOKE_INTERVAL, and TRIO_SMOKE_TIMEOUT must be whole numbers, and attempts and timeout at least 1." >&2
    exit 2
  fi
  local deadline=$((SECONDS + limit))
  local attempt=0 status remaining pause timed_out=0 ran=0
  echo "smoke: checking ${base}"
  for ((attempt = 1; attempt <= attempts; attempt++)); do
    remaining=$((deadline - SECONDS))
    if ((remaining <= 0)); then
      timed_out=1
      break
    fi
    ran=$attempt
    echo "smoke: attempt ${attempt} of ${attempts}"
    status=0
    timeout -k 2 "$remaining" node "$HERE/smoke-run.mjs" --config "$CONFIG" --base-url "$base" || status=$?
    if ((status == 0)); then
      echo "smoke: ok"
      return 0
    fi
    if ((status == 124 || status == 137)) || ((SECONDS >= deadline)); then
      timed_out=1
      break
    fi
    if ((attempt < attempts)); then
      remaining=$((deadline - SECONDS))
      if ((remaining <= 0)); then
        timed_out=1
        break
      fi
      pause="$interval"
      if ((pause > remaining)); then pause="$remaining"; fi
      echo "smoke: attempt ${attempt} failed. Retrying in ${pause}s."
      sleep "$pause"
    fi
  done
  if ((timed_out == 1)); then
    echo "smoke: failed. The checks did not pass within ${limit}s." >&2
    echo "Fix: the smoke test timed out. Check that the server is running, then run trio deploy smoke again." >&2
    exit 1
  fi
  echo "smoke: failed after ${ran} of ${attempts} attempts." >&2
  echo "Fix: the smoke test failed. Read the fail lines above, fix the server, then run trio deploy smoke again." >&2
  exit 1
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
  if [[ -z "${TRIO_TEAM_PASSWORDS_FILE:-}" ]]; then
    # mktemp creates the file with mode 0600.
    passwords="$(mktemp)"
    trap 'rm -f "$passwords"' EXIT
    if node --input-type=module -e '
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
const { app_name: app, region, teams } = JSON.parse(readFileSync(process.env.TRIO_TFVARS, "utf8"));
const read = (team) =>
  execFileSync(
    "aws",
    ["ssm", "get-parameter", "--region", region, "--name", `/${app}/team/${team}/password`, "--with-decryption", "--query", "Parameter.Value", "--output", "text"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
  ).trim();
process.stdout.write(JSON.stringify(Object.fromEntries(teams.map((team) => [team, read(team)]))));
' >"$passwords" 2>/dev/null; then
      export TRIO_TEAM_PASSWORDS_FILE="$passwords"
    else
      echo "smoke: the AWS CLI could not read the team passwords, so each workspace is only checked signed out."
    fi
  fi
  run_smoke "https://${host}"
  exit 0
fi

app="$(node -e 'const fs=require("fs"); process.stdout.write(JSON.parse(fs.readFileSync(process.env.TRIO_TFVARS,"utf8")).app_name)')"
echo "Destroying $app. This deletes the instance, disk, elastic IP, secrets, log group, and schedule."
"$TOFU" destroy -input=false -auto-approve -lock-timeout=30s -state="$STATE" -var-file="$TRIO_TFVARS" -no-color
rm -f "${STATE}.backup" "$HERE/terraform.tfstate.backup"
echo "Destroy finished. A stopped instance is not enough: destroy is what leaves nothing billable."
