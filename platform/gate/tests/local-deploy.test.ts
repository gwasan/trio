import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { gateSteps } from "../../../packages/cli/src/gate-steps.ts";
import { repoRoot } from "../src/repo-root.ts";
import { createTempDir, deleteTempDir } from "../src/temp-dir.ts";

const root = repoRoot(import.meta.url);

test("tflint plugin install uses the gate token", () => {
  const script = readFileSync(join(root, "deploy/aws/check.sh"), "utf8");
  const forward = script.indexOf('export GITHUB_TOKEN="$GH_TOKEN"');
  const init = script.indexOf('"$TFLINT" --init');
  assert.ok(forward > 0 && init > forward);
  const release = readFileSync(join(root, ".github/workflows/release.yml"), "utf8");
  const verify = release.slice(release.indexOf("- name: Verify the tagged commit"), release.indexOf("- name: Pack tarballs"));
  assert.match(verify, /GITHUB_TOKEN:\s*\$\{\{\s*github\.token\s*\}\}/);
  assert.match(verify, /GH_TOKEN:\s*\$\{\{\s*github\.token\s*\}\}/);
});

test("a digest pin is not an email address", () => {
  const probe = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { containsEmail } from "./deploy/helm/assert.mjs";
       const pin = "ghcr.io/open-telemetry/opentelemetry-collector-releases/opentelemetry-collector:0.167.0@sha256:" + "ab".repeat(32);
       if (containsEmail("image: " + pin)) process.exit(2);
       if (!containsEmail("image: " + pin + "\\nalerts: ops@example.com\\n")) process.exit(3);`,
    ],
    { cwd: root, encoding: "utf8" },
  );
  assert.equal(probe.status, 0, `${probe.stdout}\n${probe.stderr}`);
  const result = spawnSync(process.execPath, ["deploy/helm/assert.mjs", "static"], { cwd: root, encoding: "utf8" });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /helm static ok/);
});

test("helm and the local stack are gate steps", () => {
  const commands = gateSteps.map((step) => [step.command, ...step.args].join(" ")).join("\n");
  assert.match(commands, /^bash deploy\/helm\/check\.sh$/m);
  assert.match(commands, /^bash deploy\/compose-check\.sh$/m);
  const workflow = readFileSync(join(root, ".github/workflows/gate.yml"), "utf8");
  assert.equal(workflow.includes("deploy/helm/check.sh"), false);
  assert.equal(workflow.includes("deploy/compose-check.sh"), false);
});

function writeExe(file: string, body: string): void {
  writeFileSync(file, body);
  chmodSync(file, 0o755);
}

function runComposeCheck(extra: NodeJS.ProcessEnv): { status: number; docker: string; nodeLog: string } {
  const dir = createTempDir("trio-compose-");
  const dockerLog = join(dir, "docker.log");
  const nodeLog = join(dir, "node.log");
  writeFileSync(dockerLog, "");
  writeFileSync(nodeLog, "");
  writeExe(
    join(dir, "docker"),
    `#!/bin/sh
printf '%s\\n' "$*" >> "$DOCKER_LOG"
case "$*" in
  *compose*up*)
    if [ "\${DOCKER_FAIL_UP:-}" = "1" ]; then
      exit 1
    fi
    ;;
esac
exit 0
`,
  );
  writeExe(
    join(dir, "node"),
    `#!/bin/sh
printf '%s\\n' "$*" >> "$NODE_LOG"
case "$*" in
  *check-health.mjs*)
    if [ "\${NODE_FAIL_HEALTH:-}" = "1" ]; then
      exit 1
    fi
    ;;
esac
exit 0
`,
  );
  const result = spawnSync("bash", ["deploy/compose-check.sh"], {
    cwd: root,
    encoding: "utf8",
    env: {
      ...process.env,
      ...extra,
      PATH: `${dir}:${process.env.PATH ?? ""}`,
      DOCKER_LOG: dockerLog,
      NODE_LOG: nodeLog,
      TRIO_STACK_TIMEOUT: "30",
    },
  });
  const docker = readFileSync(dockerLog, "utf8");
  const recordedNode = readFileSync(nodeLog, "utf8");
  deleteTempDir(dir);
  return { status: result.status ?? 1, docker, nodeLog: recordedNode };
}

function words(line: string): string[] {
  return line.split(/\s+/).filter((word) => word.length > 0);
}

test("compose-check waits for health and deletes the memory volume", () => {
  const result = runComposeCheck({});
  assert.equal(result.status, 0, result.docker);
  const lines = result.docker.split("\n");
  const up = lines.find((line) => words(line).includes("up"));
  assert.ok(up, result.docker);
  assert.ok(words(up).includes("--wait"), up);
  const down = lines.find((line) => words(line).includes("down"));
  assert.ok(down, result.docker);
  assert.ok(words(down).includes("-v"), down);
  assert.match(result.nodeLog, /check-health\.mjs/);
});

test("compose-check retries a registry rate limit and then checks health", () => {
  const dir = createTempDir("trio-compose-rate-");
  try {
    const dockerLog = join(dir, "docker.log");
    const nodeLog = join(dir, "node.log");
    const count = join(dir, "count");
    writeFileSync(dockerLog, "");
    writeFileSync(nodeLog, "");
    writeFileSync(count, "0");
    writeExe(
      join(dir, "docker"),
      `#!/bin/sh
printf '%s\\n' "$*" >> "$DOCKER_LOG"
case "$*" in
  *compose*up*)
    n=$(cat "$COUNT")
    echo $((n + 1)) > "$COUNT"
    if [ "$n" -eq 0 ]; then
      echo "failed to fetch oauth token: 429 Too Many Requests" >&2
      exit 1
    fi
    ;;
esac
exit 0
`,
    );
    writeExe(
      join(dir, "node"),
      `#!/bin/sh
printf '%s\\n' "$*" >> "$NODE_LOG"
exit 0
`,
    );
    const result = spawnSync("bash", ["deploy/compose-check.sh"], {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH ?? ""}`,
        DOCKER_LOG: dockerLog,
        NODE_LOG: nodeLog,
        COUNT: count,
        TRIO_STACK_TIMEOUT: "30",
        TRIO_COMPOSE_RETRY_SLEEP: "0",
      },
    });
    const docker = readFileSync(dockerLog, "utf8");
    const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
    assert.equal(result.status, 0, output);
    assert.equal(docker.split("\n").filter((line) => words(line).includes("up")).length, 2);
    assert.match(readFileSync(nodeLog, "utf8"), /check-health\.mjs/);
  } finally {
    deleteTempDir(dir);
  }
});

test("compose-check fails when the stack does not come up", () => {
  const result = runComposeCheck({ DOCKER_FAIL_UP: "1" });
  assert.notEqual(result.status, 0);
  assert.equal(result.nodeLog.includes("check-health.mjs"), false, result.nodeLog);
});

test("compose-check fails when the health check fails", () => {
  const result = runComposeCheck({ NODE_FAIL_HEALTH: "1" });
  assert.notEqual(result.status, 0);
  assert.match(result.nodeLog, /check-health\.mjs/);
});

test("a wrong Helm archive hash is refused", () => {
  const dir = createTempDir("trio-helm-");
  try {
    const archive = join(dir, "helm.tar.gz");
    writeFileSync(archive, "not-the-helm-archive");
    const result = spawnSync("bash", ["deploy/helm/check.sh"], {
      cwd: root,
      encoding: "utf8",
      timeout: 20000,
      env: {
        ...process.env,
        HELM_TOOLS_DIR: join(dir, "tools"),
        HELM_ARCHIVE_FILE: archive,
      },
    });
    const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
    assert.notEqual(result.status, 0, output);
    assert.match(output, /Fix: the Helm archive does not match the pinned SHA-256/);
  } finally {
    deleteTempDir(dir);
  }
});
