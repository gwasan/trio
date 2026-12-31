#!/usr/bin/env bash
# Validates the OpenTofu module. Does not apply or destroy anything.
set -euo pipefail
cd "$(dirname "$0")"
ROOT="$(cd ../.. && pwd)"

if [[ "${1:-}" == "apply" || "${1:-}" == "destroy" || "${1:-}" == "deploy" ]]; then
  echo "Fix: check.sh does not change AWS. Use trio-deploy.sh deploy or trio-deploy.sh destroy." >&2
  exit 2
fi

INSTALL_TFLINT=1
# shellcheck disable=SC1091
source ./install-tools.sh
install_aws_tools

export AWS_EC2_METADATA_DISABLED=true
export CHECKPOINT_DISABLE=1
unset AWS_PROFILE AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN \
  AWS_WEB_IDENTITY_TOKEN_FILE AWS_CONTAINER_CREDENTIALS_RELATIVE_URI AWS_ROLE_ARN || true

echo "node"
node --test ./read-config.test.mjs ./memory.test.mjs ./runtime.test.mjs ./compose.test.mjs ./app-stack.test.mjs ./buildx.test.mjs ./smoke-stream.test.mjs ./umask-smoke.test.mjs ./bedrock-sigv4.test.mjs ./bedrock-reply.test.mjs ./portal-caddy-smoke.test.mjs ./startup.test.mjs ./issue-267.test.mjs ./issue-270.test.mjs ./issue-274.test.mjs ./issue-276.test.mjs ./post-deploy-smoke.test.mjs

echo "static"
if grep -nE 'key_name' ./*.tf; then
  echo "Fix: do not set an SSH key." >&2
  exit 1
fi
if ! grep -q 'var.ssh_cidr' ./network.tf; then
  echo "Fix: SSH must use var.ssh_cidr, which is empty when SSH is closed." >&2
  exit 1
fi
if awk '/resource "aws_vpc_security_group_ingress_rule" "ssh"/,/^}/' ./network.tf | grep -q '0.0.0.0/0'; then
  echo "Fix: SSH must not be open to 0.0.0.0/0." >&2
  exit 1
fi
if grep -nE 'random_password|secret_string' ./outputs.tf; then
  echo "Fix: outputs must not include generated passwords." >&2
  exit 1
fi
if grep -nE 'secretsmanager|aws_secretsmanager' ./*.tf ./user-data.sh.tftpl ./outputs.tf; then
  echo "Fix: team passwords belong in Parameter Store, not Secrets Manager." >&2
  exit 1
fi
if grep -nE '(^|[^0-9A-Fa-f])[0-9]{12}([^0-9A-Fa-f]|$)' ./*.tf ./user-data.sh.tftpl "$ROOT/trio.config.yaml"; then
  echo "Fix: do not commit an account id." >&2
  exit 1
fi
if ! grep -q 'docker", "compose"' ./user-data.sh.tftpl; then
  echo "Fix: user-data must run docker compose." >&2
  exit 1
fi
nothing_line="$(grep -n 'Nothing to destroy' ./trio-deploy.sh | head -1 | cut -d: -f1)"
install_line="$(grep -n 'install_aws_tools' ./trio-deploy.sh | head -1 | cut -d: -f1)"
init_line="$(grep -n 'init -input=false' ./trio-deploy.sh | head -1 | cut -d: -f1)"
if [[ -z "$nothing_line" || -z "$install_line" || -z "$init_line" || "$nothing_line" -ge "$install_line" || "$nothing_line" -ge "$init_line" ]]; then
  echo "Fix: a destroy with no state must exit before installing tools or running tofu init." >&2
  exit 1
fi
if grep -nE 'setInterval|setTimeout|bedrock|openai\.com' ./agent.mjs ./memory.mjs; then
  echo "Fix: the agent and memory processes must not poll or call a model host." >&2
  exit 1
fi
if grep -nE 'setInterval|setTimeout|fetch\(|https?://' ../runtime/serve.mjs ../runtime/providers.mjs; then
  echo "Fix: the runtime process must not poll or call a model host." >&2
  exit 1
fi
if ! grep -q 'The instance stops on this UTC schedule' ./trio-deploy.sh; then
  echo "Fix: deploy must print the auto-stop schedule." >&2
  exit 1
fi

echo "fmt"
"$TOFU" fmt -check -recursive -diff .

echo "init"
"$TOFU" init -backend=false -input=false -no-color

echo "validate"
"$TOFU" validate -no-color

echo "tflint"
# Plugin install calls the GitHub API. tflint reads GITHUB_TOKEN. The gate job passes that token as GH_TOKEN.
if [[ -z "${GITHUB_TOKEN:-}" && -n "${GH_TOKEN:-}" ]]; then
  export GITHUB_TOKEN="$GH_TOKEN"
fi
"$TFLINT" --init
"$TFLINT" --chdir "$PWD"

echo "plan"
"$TOFU" test -no-color
