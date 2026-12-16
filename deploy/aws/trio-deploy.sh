#!/usr/bin/env bash
# trio deploy aws  ->  deploy/aws/trio-deploy.sh deploy
# trio destroy aws ->  deploy/aws/trio-deploy.sh destroy
# See cli-wiring.txt. This script does not print team passwords.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
cd "$HERE"

usage() {
  echo "Fix: use deploy or destroy. Example: bash deploy/aws/trio-deploy.sh deploy" >&2
  exit 2
}

cmd="${1:-}"
if [[ "$cmd" != "deploy" && "$cmd" != "destroy" ]]; then
  usage
fi
shift

CONFIG="${TRIO_CONFIG:-$ROOT/trio.config.yaml}"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --config)
      if [[ $# -lt 2 ]]; then
        echo "Fix: --config needs a path." >&2
        exit 2
      fi
      CONFIG="$2"
      shift 2
      ;;
    *)
      echo "Fix: unknown argument $1" >&2
      exit 2
      ;;
  esac
done

if [[ "$cmd" == "destroy" && ! -f terraform.tfstate && ! -f backend.s3.tf ]]; then
  echo "No local state and no backend.s3.tf. Nothing to destroy."
  exit 0
fi

if [[ ! -f "$CONFIG" ]]; then
  echo "Fix: $CONFIG does not exist. Set TRIO_CONFIG or pass --config." >&2
  exit 1
fi

# shellcheck disable=SC1091
source "$HERE/install-tools.sh"
install_aws_tools

mkdir -p .generated
node "$HERE/read-config.mjs" "$CONFIG" > .generated/terraform.tfvars.json
app="$(node -e 'const fs=require("fs"); process.stdout.write(JSON.parse(fs.readFileSync(".generated/terraform.tfvars.json","utf8")).app_name)')"

"$TOFU" init -input=false -no-color

if [[ "$cmd" == "deploy" ]]; then
  stop="$(node -e 'const fs=require("fs"); const config=JSON.parse(fs.readFileSync(".generated/terraform.tfvars.json","utf8")); process.stdout.write(String(config.auto_stop ?? ""))')"
  if [[ -n "$stop" ]]; then
    echo "The instance stops on this UTC schedule: $stop"
  else
    echo "Auto-stop is disabled. The instance keeps running until you destroy it."
  fi
  echo "Applying $app. This creates billable resources: the instance, its disk, and an elastic IP."
  "$TOFU" apply -input=false -auto-approve -lock-timeout=30s -var-file=.generated/terraform.tfvars.json -no-color
  echo
  "$TOFU" output -no-color
  echo
  echo "Passwords were not printed. Run one password_commands entry to read a single team password."
  exit 0
fi

echo "Destroying $app. This deletes the instance, disk, elastic IP, secrets, log group, budget, and schedule."
"$TOFU" destroy -input=false -auto-approve -lock-timeout=30s -var-file=.generated/terraform.tfvars.json -no-color
rm -f terraform.tfstate.backup
echo "Destroy finished. A stopped instance is not enough: destroy is what leaves nothing billable."
