# Sourced by check.sh and trio-deploy.sh. Downloads pinned OpenTofu and tflint.
install_pinned() {
  local name="$1"
  local version="$2"
  local sha="$3"
  local url="$4"
  local tools="$5"
  local dest="$tools/$name"
  if [[ -x "$dest" ]]; then
    return 0
  fi
  local tmp
  tmp="$(mktemp -d)"
  curl -fsSL -o "$tmp/tool.zip" "$url"
  echo "$sha  $tmp/tool.zip" | sha256sum -c -
  unzip -q -o "$tmp/tool.zip" -d "$tmp"
  install -m 0755 "$tmp/$name" "$dest"
  rm -rf "$tmp"
}

install_aws_tools() {
  local here
  here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  # shellcheck disable=SC1091
  source "$here/versions.env"
  TOOLS="$here/.tools"
  mkdir -p "$TOOLS"
  install_pinned tofu "$TOFU_VERSION" "$TOFU_SHA256" \
    "https://github.com/opentofu/opentofu/releases/download/v${TOFU_VERSION}/tofu_${TOFU_VERSION}_linux_amd64.zip" \
    "$TOOLS"
  if [[ "${INSTALL_TFLINT:-0}" == "1" ]]; then
    install_pinned tflint "$TFLINT_VERSION" "$TFLINT_SHA256" \
      "https://github.com/terraform-linters/tflint/releases/download/v${TFLINT_VERSION}/tflint_linux_amd64.zip" \
      "$TOOLS"
  fi
  TOFU="$TOOLS/tofu"
  TFLINT="$TOOLS/tflint"
}
