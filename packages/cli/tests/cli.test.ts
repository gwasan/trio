import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { migrate } from "../../../migrations/0.1.0.ts";
import { addTeam } from "../src/add-team.ts";
import { appOverlayProblems, check } from "../src/check.ts";
import { createApp } from "../src/new-app.ts";
import { upgrade } from "../src/upgrade.ts";
import { trioRootFrom } from "../src/version.ts";

const trio = trioRootFrom(import.meta.url);

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "trio-app-"));
}

test("create-trio writes a pinned app and refuses a second copy", () => {
  const dir = tempDir();
  try {
    assert.equal(createApp(dir), 0);
    const config = readFileSync(join(dir, "trio.config.yaml"), "utf8");
    assert.match(config, /trio: "0\.1\.0"/);
    assert.match(config, /extends: trio\/defaults/);
    assert.doesNotMatch(config, /__TRIO_VERSION__/);
    const workflow = readFileSync(join(dir, ".github/workflows/gate.yml"), "utf8");
    assert.match(workflow, /uses: gwasan\/trio\/\.github\/workflows\/gate-reusable\.yml@v0\.1\.0/);
    assert.match(readFileSync(join(dir, "CODEOWNERS"), "utf8"), /Placeholder owner: @gwasan/);
    assert.equal(existsSync(join(dir, "apis/.gitkeep")), true);
    assert.equal(existsSync(join(dir, ".npmrc")), true);
    assert.equal(existsSync(join(dir, ".gitignore")), true);
    assert.equal(createApp(dir), 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("trio add team payments writes the layout and a secret reference", () => {
  const dir = tempDir();
  try {
    assert.equal(createApp(dir), 0);
    assert.equal(addTeam("payments", dir), 0);
    assert.equal(addTeam("platform", dir), 1);
    assert.equal(addTeam("Platform", dir), 1);
    const config = readFileSync(join(dir, "trio.config.yaml"), "utf8");
    assert.match(config, /secret:\/\/team-payments-password/);
    assert.match(config, /payments/);
    assert.doesNotMatch(readFileSync(join(dir, "deploy/helm/values.yaml"), "utf8"), /BEGIN |AKIA|ghp_|sk-/);
    const owners = readFileSync(join(dir, "CODEOWNERS"), "utf8");
    assert.match(owners, /\/apis\/payments\/ @gwasan/);
    assert.match(owners, /\/screens\/payments\/ @gwasan/);
    assert.match(owners, /\/specs\/payments\/ @gwasan/);
    assert.match(owners, /\/config\/teams\/payments\/ @gwasan/);
    for (const relative of [
      "apis/payments/src/index.ts",
      "apis/payments/tests/entry.test.ts",
      "screens/payments/src/index.ts",
      "screens/payments/tests/entry.test.ts",
      "specs/payments/.gitkeep",
      "config/teams/payments/team.yaml",
      "config/teams/payments/routines.yaml",
    ]) {
      assert.equal(existsSync(join(dir, relative)), true, relative);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an app can set an aws block and cannot put a token in it", () => {
  const dir = tempDir();
  try {
    assert.equal(createApp(dir), 0);
    const file = join(dir, "trio.config.yaml");
    const text = readFileSync(file, "utf8");
    assert.match(text, /region: ap-southeast-2/);
    assert.match(text, /^aws:/m);
    assert.deepEqual(appOverlayProblems(trio, dir), []);
    writeFileSync(file, text.replace('acme_email: ""', "acme_email: AKIAIOSFODNN7EXAMPLE"));
    assert.match(appOverlayProblems(trio, dir).join("\n"), /key or token/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the release builds dist and ships the runtime and deploy module", () => {
  const pkg = JSON.parse(readFileSync(join(trio, "package.json"), "utf8")) as {
    files: string[];
    scripts: { prepare: string };
  };
  assert.ok(pkg.files.includes("deploy"));
  assert.ok(pkg.files.includes("config/allowed-imports.txt"));
  assert.equal(pkg.scripts.prepare, "node scripts/build-dist.js");
  const release = readFileSync(join(trio, ".github/workflows/release.yml"), "utf8");
  assert.match(release, /pack-release\.ts/);
  assert.match(release, /does not publish to npm/);
  assert.doesNotMatch(release, /npm publish/);
  const pack = readFileSync(join(trio, "scripts/pack-release.ts"), "utf8");
  assert.match(pack, /spikes\/runtime/);
  assert.match(pack, /"\.\/agent": "\.\/agent\/index\.js"/);
  assert.match(pack, /deploy\/aws/);
  assert.match(readFileSync(join(trio, ".gitignore"), "utf8"), /^dist\//m);
});

test("an app cannot replace platform checks", () => {
  const dir = tempDir();
  try {
    assert.equal(createApp(dir), 0);
    const file = join(dir, "trio.config.yaml");
    writeFileSync(file, `${readFileSync(file, "utf8")}checks: []\n`);
    const problems = appOverlayProblems(trio, dir).join("\n");
    assert.match(problems, /checks/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("upgrade runs the no-op migration and bumps the pin", async () => {
  const dir = tempDir();
  try {
    assert.equal(createApp(dir), 0);
    const config = join(dir, "trio.config.yaml");
    writeFileSync(config, readFileSync(config, "utf8").replaceAll("0.1.0", "0.0.0"));
    const workflow = join(dir, ".github/workflows/gate.yml");
    writeFileSync(workflow, readFileSync(workflow, "utf8").replaceAll("@v0.1.0", "@v0.0.0"));
    writeFileSync(join(dir, "KEEP.txt"), "keep\n");
    const files = new Map([["KEEP.txt", "keep\n"]]);
    assert.deepEqual([...migrate(files)], [...files]);
    assert.equal(await upgrade("0.1.0", dir), 0);
    assert.equal(readFileSync(join(dir, "KEEP.txt"), "utf8"), "keep\n");
    assert.match(readFileSync(config, "utf8"), /trio: "0\.1\.0"/);
    assert.match(readFileSync(workflow, "utf8"), /@v0\.1\.0/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runtime, gate, and trio share one version", () => {
  const version = (JSON.parse(readFileSync(join(trio, "package.json"), "utf8")) as { version: string }).version;
  for (const file of [
    "platform/agent-runtime/package.json",
    "platform/gate/package.json",
    "platform/portal/package.json",
    "packages/cli/package.json",
  ]) {
    const parsed = JSON.parse(readFileSync(join(trio, file), "utf8")) as { version: string };
    assert.equal(parsed.version, version, file);
  }
});

test("trio check passes on a scaffolded team", () => {
  const dir = tempDir();
  const link = join(dir, "node_modules/trio");
  const types = join(dir, "node_modules/@types/node");
  try {
    assert.equal(createApp(dir), 0);
    mkdirSync(join(dir, "node_modules/@types"), { recursive: true });
    symlinkSync(trio, link, "dir");
    symlinkSync(join(trio, "node_modules/@types/node"), types, "dir");
    assert.equal(addTeam("payments", dir), 0);
    const schema = join(trio, ".venv/bin/check-jsonschema");
    if (existsSync(schema)) process.env.TRIO_JSONSCHEMA_BIN = schema;
    assert.equal(check(dir), 0);
  } finally {
    rmSync(link, { force: true });
    rmSync(types, { force: true });
    rmSync(dir, { recursive: true, force: true });
    delete process.env.TRIO_JSONSCHEMA_BIN;
  }
});
