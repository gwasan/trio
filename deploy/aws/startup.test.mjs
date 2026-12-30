import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { renderStack } from "../../template/app/deploy/app-stack.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "../..");

test("user-data clones with an optional Parameter Store token and never prints it", () => {
  const userData = readFileSync(join(here, "user-data.sh.tftpl"), "utf8");
  assert.match(userData, /\/\{app\}\/github\/token/);
  assert.match(userData, /GIT_ASKPASS/);
  assert.match(userData, /TRIO_GITHUB_TOKEN/);
  assert.match(userData, /stderr=subprocess.DEVNULL/);
  assert.equal(userData.includes("print(github"), false);
  assert.equal(userData.includes("print(github_token"), false);
  assert.match(userData, /TRIO_DELIVERY_MODE/);
  assert.match(userData, /TRIO_TARGET_ROOT/);
  assert.match(userData, /GITHUB_TOKEN/);
  assert.match(userData, /git_env = os.environ.copy\(\)/);
  const tokenAt = userData.indexOf("github = github_token()");
  const fetchAt = userData.indexOf('"fetch", "--depth", "1", "origin", git_ref');
  assert.ok(tokenAt >= 0 && fetchAt > tokenAt);
});

test("the instance role reads /<app>/* and Bedrock inference profiles", () => {
  const iam = readFileSync(join(here, "iam.tf"), "utf8");
  assert.match(iam, /ssm:GetParameter/);
  assert.match(iam, /ssm:GetParametersByPath/);
  assert.match(iam, /parameter\/\$\{var.app_name\}\/\*/);
  assert.match(iam, /arn:aws:bedrock:\*::foundation-model\/\*/);
  assert.match(iam, /arn:aws:bedrock:\*:\*:inference-profile\/\*/);
  assert.match(iam, /bedrock:InvokeModel/);
  assert.match(iam, /bedrock:InvokeModelWithResponseStream/);
});

test("the AWS portal compose receives Bedrock and GitHub delivery settings", () => {
  const compose = readFileSync(join(here, "compose.yaml"), "utf8");
  assert.match(compose, /TRIO_PROVIDER: \$\{TRIO_PROVIDER:-bedrock\}/);
  assert.match(compose, /TRIO_MODEL: \$\{TRIO_MODEL:-\}/);
  assert.match(compose, /TRIO_MODELS: \$\{TRIO_MODELS:-\}/);
  assert.match(compose, /AWS_REGION: \$\{AWS_REGION\}/);
  assert.match(compose, /GITHUB_TOKEN: \$\{GITHUB_TOKEN:-\}/);
  assert.match(compose, /TRIO_DELIVERY_MODE: \$\{TRIO_DELIVERY_MODE:-github\}/);
  assert.match(compose, /TRIO_TARGET_ROOT: \$\{TRIO_TARGET_ROOT:-\/opt\/trio\}/);
  assert.match(compose, /\/opt\/trio:\/opt\/trio/);
  assert.equal(compose.includes("AWS_ACCESS_KEY_ID"), false);
});

test("the rendered app stack passes Bedrock and GitHub delivery into portal and agent", () => {
  const rendered = renderStack({
    appName: "trio-app",
    teams: ["payments"],
    host: "203-0-113-10.sslip.io",
    region: "ap-southeast-2",
    modelId: "openai.gpt-oss-20b-1:0",
  });
  assert.match(rendered.compose, /TRIO_PROVIDER: bedrock/);
  assert.match(rendered.compose, /AWS_REGION: ap-southeast-2/);
  assert.match(rendered.compose, /TRIO_MODEL: openai.gpt-oss-20b-1:0/);
  assert.match(rendered.compose, /TRIO_MODELS: openai.gpt-oss-20b-1:0/);
  assert.match(rendered.compose, /GITHUB_TOKEN: \$\{GITHUB_TOKEN:-\}/);
  assert.match(rendered.compose, /TRIO_DELIVERY_MODE: \$\{TRIO_DELIVERY_MODE:-local\}/);
  assert.match(rendered.compose, /TRIO_TARGET_ROOT: \$\{TRIO_TARGET_ROOT:-\/opt\/trio\}/);
  assert.equal(rendered.compose.includes("AWS_ACCESS_KEY_ID"), false);
});

test("the rendered stack propagates every configured model into TRIO_MODELS", () => {
  const rendered = renderStack({
    appName: "trio-app",
    teams: ["team-a"],
    appTeams: [],
    host: "203-0-113-10.sslip.io",
    region: "ap-southeast-2",
    modelId: "openai.gpt-oss-20b-1:0",
    modelIds: ["openai.gpt-oss-20b-1:0", "amazon.nova-lite-v1:0"],
  });
  assert.match(rendered.compose, /TRIO_MODEL: openai.gpt-oss-20b-1:0/);
  assert.match(rendered.compose, /TRIO_MODELS: openai.gpt-oss-20b-1:0,amazon.nova-lite-v1:0/);
});

test("the portal image installs git and gh for GitHub delivery", () => {
  const dockerfile = readFileSync(join(root, "deploy/Dockerfile"), "utf8");
  assert.match(dockerfile, /apt-get install -y --no-install-recommends git/);
  assert.match(dockerfile, /cli.github.com/);
});
