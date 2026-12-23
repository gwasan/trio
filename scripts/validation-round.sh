#!/usr/bin/env bash
# One validation round for the demo app, as a first-time deployment of this trio.
#
# Order, outside --dry-run:
#   1. Tear down any previous demo deployment and verify nothing is left.
#   2. Generate a fresh app from this commit (create-trio when it exists).
#   3. Run `trio add team` for payments, orders, catalog, accounts, and support.
#   4. Deploy that app from scratch.
#   5. Smoke-test it.
#   6. Run it locally with Docker Compose.
#   7. Tear it down again and verify nothing is left.
#
# A missing TRIO_AWS_PROFILE, aws, or docker fails the round. It does not skip those steps.
# --dry-run writes the evidence file and labels every step dry-run. It does not call AWS, Docker, or the CLIs.
#
# create-trio, trio add team, and trio check are the packaged commands.
# A generated identities list loads. When deploy then fails, the step records the
# command's error line. It does not skip the step.
# TRIO_DEPLOY_CONFIG, when set, replaces the generated trio.config.yaml before
# read-config so the step can record a read-config rejection.

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DRY_RUN=0
ROUND=""
APP_DIR=""
PACK_DIR=""
STEPS_FILE=""
STARTED_MS=""
COMMIT=""
VERSION=""
APP_NAME=""
REGION=""
STEP_DETAIL=""

usage() {
  echo "Fix: use scripts/validation-round.sh [--dry-run] <round>" >&2
  echo "The round is a positive integer. Example: scripts/validation-round.sh --dry-run 1" >&2
  exit 2
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run) DRY_RUN=1; shift ;;
    --) shift; break ;;
    -*) usage ;;
    *)
      if [[ -n "$ROUND" ]]; then usage; fi
      ROUND="$1"
      shift
      ;;
  esac
done
if [[ $# -gt 0 || -z "$ROUND" || ! "$ROUND" =~ ^[1-9][0-9]*$ ]]; then
  usage
fi

ms() { node -e 'process.stdout.write(String(Date.now()))'; }
iso_now() { date -u +%Y-%m-%dT%H:%M:%SZ; }

read_identity() {
  node -e '
    const fs = require("fs");
    const text = fs.readFileSync(process.argv[1], "utf8");
    const app = /^app:\s*([a-z][a-z0-9-]{0,31})\s*$/m.exec(text);
    const region = /^region:\s*([a-z]{2}-[a-z]+-\d)\s*$/m.exec(text);
    if (!app || !region) {
      console.error("Fix: trio.config.yaml needs app and region.");
      process.exit(1);
    }
    process.stdout.write(app[1] + "\n" + region[1] + "\n");
  ' "$ROOT/trio.config.yaml"
}

record() {
  local name="$1" status="$2" seconds="$3" detail="$4"
  node -e '
    const fs = require("fs");
    const row = {
      name: process.argv[2],
      status: process.argv[3],
      seconds: Number(process.argv[4]),
      detail: process.argv[5],
    };
    fs.appendFileSync(process.argv[1], JSON.stringify(row) + "\n");
  ' "$STEPS_FILE" "$name" "$status" "$seconds" "$detail"
}

run_step() {
  local name="$1"
  shift
  if [[ "$DRY_RUN" -eq 1 ]]; then
    record "$name" "dry-run" "0.000" "dry-run"
    return 0
  fi
  STEP_DETAIL=""
  local start end status detail
  start="$(ms)"
  if "$@"; then status="pass"; else status="fail"; fi
  end="$(ms)"
  detail="${STEP_DETAIL:-$status}"
  local seconds
  seconds="$(node -e 'process.stdout.write(((Number(process.argv[2]) - Number(process.argv[1])) / 1000).toFixed(3))' "$start" "$end")"
  record "$name" "$status" "$seconds" "$detail"
}

write_evidence() {
  node -e '
    const fs = require("fs");
    const lines = fs.readFileSync(process.argv[1], "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
    const gaps = lines.filter((step) => step.status === "fail").map((step) => step.name + ": " + step.detail);
    const dry = process.argv[3] === "1";
    const status = gaps.length === 0 ? (dry ? "dry-run" : "pass") : "fail";
    const started = Number(process.argv[6]);
    const body = {
      round: Number(process.argv[2]),
      dry_run: process.argv[3] === "1",
      status,
      trio_commit: process.argv[4],
      trio_version: process.argv[5],
      started_at: process.argv[7],
      seconds: Number(((Date.now() - started) / 1000).toFixed(3)),
      steps: lines,
      gaps,
    };
    fs.mkdirSync(process.argv[8], { recursive: true });
    fs.writeFileSync(process.argv[9], JSON.stringify(body, null, 2) + "\n");
    process.exit(status === "fail" ? 1 : 0);
  ' "$STEPS_FILE" "$ROUND" "$DRY_RUN" "$COMMIT" "$VERSION" "$STARTED_MS" "$STARTED_AT" "$ROOT/evidence" "$ROOT/evidence/round-${ROUND}.json"
}

aws_cli() {
  AWS_PROFILE="$TRIO_AWS_PROFILE" AWS_PAGER="" aws "$@"
}

cleanup_known() {
  local ids allocs gid secrets name vols account topic
  ids="$(aws_cli ec2 describe-instances --region "$REGION" \
    --filters "Name=tag:App,Values=$APP_NAME" "Name=instance-state-name,Values=pending,running,stopping,stopped" \
    --query 'Reservations[].Instances[].InstanceId' --output text)"
  if [[ -n "$ids" && "$ids" != "None" ]]; then
    # shellcheck disable=SC2086
    aws_cli ec2 terminate-instances --region "$REGION" --instance-ids $ids >/dev/null
    # shellcheck disable=SC2086
    aws_cli ec2 wait instance-terminated --region "$REGION" --instance-ids $ids
  fi
  allocs="$(aws_cli ec2 describe-addresses --region "$REGION" --filters "Name=tag:App,Values=$APP_NAME" --query 'Addresses[].AllocationId' --output text)"
  if [[ -n "$allocs" && "$allocs" != "None" ]]; then
    for alloc in $allocs; do
      aws_cli ec2 release-address --region "$REGION" --allocation-id "$alloc" >/dev/null
    done
  fi
  vols="$(aws_cli ec2 describe-volumes --region "$REGION" \
    --filters "Name=tag:Name,Values=${APP_NAME}-root" "Name=status,Values=available" \
    --query 'Volumes[].VolumeId' --output text)"
  if [[ -n "$vols" && "$vols" != "None" ]]; then
    for vol in $vols; do
      aws_cli ec2 delete-volume --region "$REGION" --volume-id "$vol" >/dev/null
    done
  fi
  gid="$(aws_cli ec2 describe-security-groups --region "$REGION" --filters "Name=group-name,Values=${APP_NAME}-https" --query 'SecurityGroups[].GroupId' --output text)"
  if [[ -n "$gid" && "$gid" != "None" ]]; then
    for group in $gid; do
      aws_cli ec2 delete-security-group --region "$REGION" --group-id "$group" >/dev/null
    done
  fi
  secrets="$(aws_cli ssm describe-parameters --region "$REGION" --parameter-filters "Key=Name,Option=BeginsWith,Values=/${APP_NAME}/team/" --query 'Parameters[].Name' --output text)"
  if [[ -n "$secrets" && "$secrets" != "None" ]]; then
    for name in $secrets; do
      aws_cli ssm delete-parameter --region "$REGION" --name "$name" >/dev/null
    done
  fi
  aws_cli logs delete-log-group --region "$REGION" --log-group-name "$APP_NAME" >/dev/null 2>&1 || true
  aws_cli iam remove-role-from-instance-profile --instance-profile-name "${APP_NAME}-instance" --role-name "${APP_NAME}-instance" >/dev/null 2>&1 || true
  aws_cli iam delete-instance-profile --instance-profile-name "${APP_NAME}-instance" >/dev/null 2>&1 || true
  aws_cli iam delete-role-policy --role-name "${APP_NAME}-instance" --policy-name "${APP_NAME}-bedrock" >/dev/null 2>&1 || true
  aws_cli iam delete-role-policy --role-name "${APP_NAME}-instance" --policy-name "${APP_NAME}-secrets" >/dev/null 2>&1 || true
  aws_cli iam delete-role-policy --role-name "${APP_NAME}-instance" --policy-name "${APP_NAME}-logs" >/dev/null 2>&1 || true
  aws_cli iam detach-role-policy --role-name "${APP_NAME}-instance" --policy-arn "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore" >/dev/null 2>&1 || true
  aws_cli iam delete-role --role-name "${APP_NAME}-instance" >/dev/null 2>&1 || true
  aws_cli scheduler delete-schedule --region "$REGION" --name "${APP_NAME}-auto-stop" >/dev/null 2>&1 || true
  aws_cli iam delete-role-policy --role-name "${APP_NAME}-auto-stop" --policy-name "${APP_NAME}-auto-stop" >/dev/null 2>&1 || true
  aws_cli iam delete-role --role-name "${APP_NAME}-auto-stop" >/dev/null 2>&1 || true
  account="$(aws_cli sts get-caller-identity --query Account --output text)"
  aws_cli budgets delete-budget --account-id "$account" --budget-name "${APP_NAME}-monthly" >/dev/null 2>&1 || true
  topic="$(aws_cli sns list-topics --region us-east-1 --query "Topics[?ends_with(TopicArn, ':${APP_NAME}-budget')].TopicArn" --output text)"
  if [[ -n "$topic" && "$topic" != "None" ]]; then
    aws_cli sns delete-topic --region us-east-1 --topic-arn "$topic" >/dev/null
  fi
}

verify_clear() {
  local problems=() page token arns ids allocs gid secrets groups logs role profile budget
  token=""
  while true; do
    if [[ -n "$token" ]]; then
      page="$(aws_cli resourcegroupstaggingapi get-resources --region "$REGION" --tag-filters "Key=App,Values=$APP_NAME" --starting-token "$token" --output json)"
    else
      page="$(aws_cli resourcegroupstaggingapi get-resources --region "$REGION" --tag-filters "Key=App,Values=$APP_NAME" --output json)"
    fi
    arns="$(node -e 'const page = JSON.parse(process.argv[1]); for (const item of page.ResourceTagMappingList ?? []) console.log(item.ResourceARN);' "$page")"
    if [[ -n "$arns" ]]; then problems+=("tagged resources: $arns"); fi
    token="$(node -e 'const page = JSON.parse(process.argv[1]); process.stdout.write(page.PaginationToken ?? "");' "$page")"
    [[ -z "$token" ]] && break
  done
  ids="$(aws_cli ec2 describe-instances --region "$REGION" --filters "Name=tag:App,Values=$APP_NAME" "Name=instance-state-name,Values=pending,running,stopping,stopped" --query 'Reservations[].Instances[].InstanceId' --output text)"
  if [[ -n "$ids" && "$ids" != "None" ]]; then problems+=("instances: $ids"); fi
  allocs="$(aws_cli ec2 describe-addresses --region "$REGION" --filters "Name=tag:App,Values=$APP_NAME" --query 'Addresses[].AllocationId' --output text)"
  if [[ -n "$allocs" && "$allocs" != "None" ]]; then problems+=("addresses: $allocs"); fi
  gid="$(aws_cli ec2 describe-security-groups --region "$REGION" --filters "Name=group-name,Values=${APP_NAME}-https" --query 'SecurityGroups[].GroupId' --output text)"
  if [[ -n "$gid" && "$gid" != "None" ]]; then problems+=("security groups: $gid"); fi
  secrets="$(aws_cli ssm describe-parameters --region "$REGION" --parameter-filters "Key=Name,Option=BeginsWith,Values=/${APP_NAME}/team/" --query 'Parameters[].Name' --output text)"
  if [[ -n "$secrets" && "$secrets" != "None" ]]; then problems+=("parameters: $secrets"); fi
  logs="$(aws_cli logs describe-log-groups --region "$REGION" --log-group-name-prefix "$APP_NAME" --query 'logGroups[].logGroupName' --output text)"
  if [[ "$logs" == "$APP_NAME" || "$logs" == *$'\t'"$APP_NAME"* || "$logs" == "$APP_NAME"* ]]; then
    problems+=("log groups: $logs")
  fi
  if role="$(aws_cli iam get-role --role-name "${APP_NAME}-instance" --query 'Role.RoleName' --output text 2>&1)"; then
    problems+=("iam role: $role")
  elif [[ "$role" != *NoSuchEntity* ]]; then
    problems+=("iam get-role: $role")
  fi
  if profile="$(aws_cli iam get-instance-profile --instance-profile-name "${APP_NAME}-instance" --query 'InstanceProfile.InstanceProfileName' --output text 2>&1)"; then
    problems+=("instance profile: $profile")
  elif [[ "$profile" != *NoSuchEntity* ]]; then
    problems+=("iam get-instance-profile: $profile")
  fi
  groups="$(aws_cli logs describe-log-groups --region "$REGION" --log-group-name-prefix "$APP_NAME" --query 'logGroups[?logGroupName==`'"$APP_NAME"'`].logGroupName' --output text 2>/dev/null || true)"
  if [[ "$groups" == "$APP_NAME" ]]; then problems+=("log group $APP_NAME"); fi
  account="$(aws_cli sts get-caller-identity --query Account --output text)"
  if budget="$(aws_cli budgets describe-budget --account-id "$account" --budget-name "${APP_NAME}-monthly" --query 'Budget.BudgetName' --output text 2>&1)"; then
    problems+=("budget: $budget")
  elif [[ "$budget" != *NotFound* ]]; then
    problems+=("budgets describe-budget: $budget")
  fi
  if ((${#problems[@]} > 0)); then
    printf '%s; ' "${problems[@]}"
    return 1
  fi
  return 0
}

require_profile() {
  if [[ -z "${TRIO_AWS_PROFILE:-}" ]]; then
    STEP_DETAIL="TRIO_AWS_PROFILE is not set"
    return 1
  fi
  return 0
}

teardown_demo() {
  local state_dir="$1"
  require_profile || return 1
  if ! command -v aws >/dev/null 2>&1; then
    STEP_DETAIL="aws is not installed"
    return 1
  fi
  if [[ -f "$state_dir/trio-deploy.sh" ]]; then
    AWS_PROFILE="$TRIO_AWS_PROFILE" bash "$state_dir/trio-deploy.sh" destroy || true
  fi
  cleanup_known
  local left
  if ! left="$(verify_clear)"; then
    STEP_DETAIL="leftovers: ${left}"
    return 1
  fi
  STEP_DETAIL="nothing left"
  return 0
}

trio_cli() {
  node --experimental-strip-types "$ROOT/packages/cli/src/cli.ts" "$@"
}

create_app() {
  APP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/trio-round.XXXXXX")"
  if [[ ! -f "$ROOT/packages/cli/src/cli.ts" ]]; then
    STEP_DETAIL="create-trio is not in this commit"
    return 1
  fi
  if ! trio_cli new "$APP_DIR"; then
    STEP_DETAIL="create-trio failed"
    return 1
  fi
  STEP_DETAIL="create-trio at $COMMIT"
}

add_team() {
  local name="$1"
  if [[ -z "$APP_DIR" || ! -f "$ROOT/packages/cli/src/cli.ts" ]]; then
    STEP_DETAIL="trio add team needs an app from create-trio"
    return 1
  fi
  if ! trio_cli add team "$name" --dir "$APP_DIR"; then
    STEP_DETAIL="trio add team $name failed"
    return 1
  fi
  STEP_DETAIL="$name"
}

install_app() {
  local work tarball
  if [[ -z "$APP_DIR" || ! -f "$APP_DIR/package.json" ]]; then
    STEP_DETAIL="trio check needs an app from create-trio"
    return 1
  fi
  work="$(mktemp -d "${TMPDIR:-/tmp}/trio-pack.XXXXXX")"
  PACK_DIR="$work"
  if ! node "$ROOT/scripts/build-dist.js" >"$work/build.log" 2>&1; then
    STEP_DETAIL="build-dist failed"
    return 1
  fi
  if ! (cd "$ROOT" && pnpm pack --pack-destination "$work" >"$work/pack.log" 2>&1); then
    STEP_DETAIL="pnpm pack failed"
    return 1
  fi
  tarball="$(find "$work" -name '*.tgz' -print -quit)"
  if [[ -z "$tarball" ]]; then
    STEP_DETAIL="pnpm pack produced no tarball"
    return 1
  fi
  node -e '
    const fs = require("fs");
    const pkg = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    pkg.dependencies = { ...(pkg.dependencies ?? {}), trio: process.argv[2] };
    pkg.devDependencies = { ...(pkg.devDependencies ?? {}) };
    if (pkg.devDependencies["@types/node"] === undefined) pkg.devDependencies["@types/node"] = "^22.19.0";
    fs.writeFileSync(process.argv[1], JSON.stringify(pkg, null, 2) + "\n");
  ' "$APP_DIR/package.json" "$tarball"
  if ! (cd "$APP_DIR" && pnpm install --ignore-scripts >"$work/install.log" 2>&1); then
    STEP_DETAIL="pnpm install of the trio tarball and @types/node failed"
    return 1
  fi
  if [[ ! -f "$APP_DIR/node_modules/trio/platform/tsconfig/base.json" ]]; then
    STEP_DETAIL="the installed trio tarball has no platform/tsconfig/base.json"
    return 1
  fi
  if [[ ! -d "$APP_DIR/node_modules/@types/node" ]]; then
    STEP_DETAIL="@types/node was not installed"
    return 1
  fi
}

check_app() {
  if [[ -z "$APP_DIR" || ! -f "$ROOT/packages/cli/src/cli.ts" ]]; then
    STEP_DETAIL="trio check needs an app from create-trio"
    return 1
  fi
  install_app || return 1
  if ! trio_cli check --dir "$APP_DIR"; then
    STEP_DETAIL="trio check failed"
    return 1
  fi
  STEP_DETAIL="trio check"
}

add_payments() { add_team payments; }
add_orders() { add_team orders; }
add_catalog() { add_team catalog; }
add_accounts() { add_team accounts; }
add_support() { add_team support; }

deploy_app() {
  require_profile || return 1
  if ! command -v aws >/dev/null 2>&1; then
    STEP_DETAIL="aws is not installed"
    return 1
  fi
  if [[ -z "$APP_DIR" || ! -f "$APP_DIR/trio.config.yaml" ]]; then
    STEP_DETAIL="fresh app has no trio.config.yaml"
    return 1
  fi
  if [[ -n "${TRIO_DEPLOY_CONFIG:-}" ]]; then
    cp "$TRIO_DEPLOY_CONFIG" "$APP_DIR/trio.config.yaml"
  fi
  local parsed
  if ! parsed="$(node "$ROOT/deploy/aws/read-config.mjs" "$APP_DIR/trio.config.yaml" 2>&1)"; then
    STEP_DETAIL="deploy failed: ${parsed//$'\n'/ }"
    return 1
  fi
  local deploy_out reason
  if ! deploy_out="$(AWS_PROFILE="$TRIO_AWS_PROFILE" timeout -k 30 1200 nice bash "$ROOT/deploy/aws/trio-deploy.sh" deploy --config "$APP_DIR/trio.config.yaml" 2>&1)"; then
    reason="$(printf '%s\n' "$deploy_out" | grep -m1 -E '^(Error:|Fix:)' || true)"
    if [[ -z "$reason" ]]; then
      reason="$(printf '%s\n' "$deploy_out" | tail -n 1)"
    fi
    STEP_DETAIL="deploy failed: ${reason//$'\r'/}"
    return 1
  fi
  STEP_DETAIL="deployed $COMMIT"
}

smoke_app() {
  require_profile || return 1
  if [[ ! -f "$ROOT/deploy/aws/.generated/terraform.tfvars.json" ]]; then
    STEP_DETAIL="deploy did not publish a hostname"
    return 1
  fi
  local hostname deadline code team
  hostname="$(
    cd "$APP_DIR/deploy/aws"
    # shellcheck disable=SC1091
    source ./install-tools.sh
    install_aws_tools
    "$TOFU" output -raw hostname
  )"
  if [[ -z "$hostname" || "$hostname" == "null" ]]; then
    STEP_DETAIL="deploy did not publish a hostname"
    return 1
  fi
  deadline=$((SECONDS + 600))
  while (( SECONDS < deadline )); do
    code="$(curl -fsS -o /dev/null -w '%{http_code}' --max-time 15 "https://${hostname}/health" || true)"
    team="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 15 "https://${hostname}/team/payments" || true)"
    if [[ "$code" == "200" && "$team" == "401" ]]; then
      STEP_DETAIL="https://${hostname}/health"
      return 0
    fi
    sleep 5
  done
  STEP_DETAIL="smoke failed for https://${hostname}/health (health ${code:-none}, team ${team:-none})"
  return 1
}

local_run() {
  if [[ -z "$APP_DIR" ]]; then
    STEP_DETAIL="no fresh app"
    return 1
  fi
  if ! command -v docker >/dev/null 2>&1; then
    STEP_DETAIL="docker is not installed"
    return 1
  fi
  if ! (cd "$APP_DIR" && timeout -k 10 120 nice docker compose -f deploy/compose.yaml up --build --wait); then
    (cd "$APP_DIR" && timeout -k 10 30 nice docker compose -f deploy/compose.yaml down) >/dev/null 2>&1 || true
    STEP_DETAIL="local compose did not become healthy within 120s"
    return 1
  fi
  (cd "$APP_DIR" && timeout -k 10 30 nice docker compose -f deploy/compose.yaml down) >/dev/null 2>&1 || true
  STEP_DETAIL="local health ok"
}

finish() {
  local status=$?
  if [[ -n "$PACK_DIR" && -d "$PACK_DIR" ]]; then
    rm -rf "$PACK_DIR"
  fi
  if [[ -n "$APP_DIR" && -d "$APP_DIR" ]]; then
    if [[ "$DRY_RUN" -eq 0 ]] && command -v docker >/dev/null 2>&1; then
      (cd "$APP_DIR" && timeout -k 10 30 nice docker compose -f deploy/compose.yaml down) >/dev/null 2>&1 || true
    fi
    rm -rf "$APP_DIR"
  fi
  if [[ -n "$STEPS_FILE" && -f "$STEPS_FILE" ]]; then
    set +e
    write_evidence
    status=$?
    set -e
  fi
  exit "$status"
}

COMMIT="$(git -C "$ROOT" rev-parse HEAD)"
PKG_VERSION="$(node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).version)' "$ROOT/package.json")"
VERSION="${PKG_VERSION}+${COMMIT}"
mapfile -t identity < <(read_identity)
APP_NAME="${identity[0]}"
REGION="${identity[1]}"
STEPS_FILE="$(mktemp)"
STARTED_MS="$(ms)"
STARTED_AT="$(iso_now)"
trap finish EXIT

run_step teardown-previous teardown_demo "$ROOT/deploy/aws"
run_step create-app create_app
run_step add-team-payments add_payments
run_step add-team-orders add_orders
run_step add-team-catalog add_catalog
run_step add-team-accounts add_accounts
run_step add-team-support add_support
run_step trio-check check_app
run_step deploy deploy_app
run_step smoke smoke_app
run_step local-run local_run
run_step teardown-after teardown_demo "${APP_DIR:-$ROOT}/deploy/aws"
