import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { platformDriftProblems } from "../../../platform/gate/src/platform-drift.ts";
import { releaseWorkspaceYaml } from "../../../platform/gate/src/runtime-pack.ts";
import {
  allowBuildsYaml,
  applyAllowBuilds,
  gitDepPath,
  gitPrepareAllowed,
  missingPnpmMessage,
  supportedPnpm,
  unsupportedPnpmMessage,
} from "../src/git-build.ts";
import { createApp } from "../src/new-app.ts";
import { trioRootFrom } from "../src/version.ts";

const trio = trioRootFrom(import.meta.url);
const commit = "d21e2c5740ce5ec097e47ea55b969b3061648b68";

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "trio-git-build-"));
}

function readmeScript(): string {
  const readme = readFileSync(join(trio, "README.md"), "utf8");
  const script = [...readme.matchAll(/```sh\n([\s\S]*?)```/g)]
    .map((match) => match[1] ?? "")
    .find((text) => text.includes("github:gwasan/trio#v"));
  if (script === undefined) throw new Error("README tag install steps were not found");
  return script;
}

function fakePnpm(dir: string, version: string | undefined): NodeJS.ProcessEnv {
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const body = version === undefined
    ? "#!/bin/sh\nexit 1\n"
    : `#!/bin/sh\nif [ "$1" = "-v" ]; then printf '%s\\n' '${version}'; exit 0; fi\nexit 1\n`;
  writeFileSync(join(bin, "pnpm"), body, { mode: 0o755 });
  return { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` };
}

test("the README allowBuilds blocks match the pnpm each version accepts", () => {
  const blocks = [...readmeScript().matchAll(/<< 'EOF'\n([\s\S]*?)EOF/g)].map((match) => match[1] ?? "");
  assert.equal(blocks[0], allowBuildsYaml("10.33.4"));
  assert.equal(blocks[1], allowBuildsYaml("12.29.0"));
  assert.equal(supportedPnpm("10.33.4"), "10.33.4");
  assert.equal(supportedPnpm("10.33.5"), "10.33.4");
  assert.equal(supportedPnpm("10.34.6"), "10.33.4");
  assert.equal(supportedPnpm("12.29.0"), "12");
  assert.equal(supportedPnpm("12.0.0"), "12");
  assert.equal(supportedPnpm("11.0.0"), undefined);
  assert.equal(supportedPnpm("10.33.3"), undefined);
  assert.equal(supportedPnpm("9.15.0"), undefined);
  assert.equal(supportedPnpm("12.29.0-rc.1"), undefined);
});

test("a package name approves git prepare on pnpm 10 and the repository URL approves it on pnpm 12", () => {
  const tarball = gitDepPath(commit, "tarball");
  const clone = gitDepPath(commit, "clone");
  assert.equal(gitPrepareAllowed({ trio: true, esbuild: true }, "10.33.4", tarball), true);
  assert.equal(gitPrepareAllowed({ trio: true }, "12.29.0", tarball), false);
  assert.equal(gitPrepareAllowed({ trio: true }, "12.29.0", clone), false);
  assert.equal(gitPrepareAllowed({ "trio@git+https://github.com/gwasan/trio.git": true, esbuild: true }, "12.29.0", tarball), true);
  assert.equal(gitPrepareAllowed({ "trio@git+https://github.com/gwasan/trio.git": true }, "12.0.0", clone), true);
  assert.equal(gitPrepareAllowed({ "trio@git+https://github.com/gwasan/trio.git": true }, "10.33.4", tarball), false);
  assert.equal(gitPrepareAllowed({ trio: false, "trio@git+https://github.com/gwasan/trio.git": true }, "12.29.0", tarball), false);
});

test("create-trio writes the pnpm 12 allowBuilds block and keeps the workspace on the template", () => {
  const dir = tempDir();
  const bin = tempDir();
  try {
    assert.equal(createApp(dir, fakePnpm(bin, "12.29.0")), 0);
    const workspace = readFileSync(join(dir, "pnpm-workspace.yaml"), "utf8");
    const template = readFileSync(join(trio, "template/app/pnpm-workspace.yaml"), "utf8");
    assert.equal(workspace, applyAllowBuilds(template, "12.29.0"));
    assert.equal(statSync(join(dir, "bin", "pnpm")).mode & 0o111, 0o111);
    assert.match(readFileSync(join(dir, "package.json"), "utf8"), /"packageManager": "pnpm@12\.29\.0"/);
    assert.deepEqual(platformDriftProblems(dir, trio), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(bin, { recursive: true, force: true });
  }
});

test("create-trio stops before writing an app when pnpm is not a supported version", () => {
  const dir = tempDir();
  const bin = tempDir();
  const errors: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    errors.push(args.map(String).join(" "));
  };
  try {
    rmSync(dir, { recursive: true, force: true });
    assert.equal(createApp(dir, fakePnpm(bin, "11.2.0")), 1);
    assert.equal(errors.join("\n"), unsupportedPnpmMessage("11.2.0"));
    const missing = tempDir();
    try {
      assert.equal(createApp(join(missing, "app"), fakePnpm(missing, undefined)), 1);
      assert.match(errors.join("\n"), new RegExp(missingPnpmMessage().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    } finally {
      rmSync(missing, { recursive: true, force: true });
    }
  } finally {
    console.error = original;
    rmSync(dir, { recursive: true, force: true });
    rmSync(bin, { recursive: true, force: true });
  }
});

test("the README tag install stops with the supported pnpm versions", () => {
  const dir = tempDir();
  const bin = tempDir();
  try {
    const result = spawnInstall(dir, fakePnpm(bin, "11.2.0"));
    assert.equal(result.status, 1);
    assert.match(result.output, new RegExp(unsupportedPnpmMessage("11.2.0").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.equal(result.output.includes("ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(bin, { recursive: true, force: true });
  }
});

test("the README release install workspace matches pnpm 10 and pnpm 12", () => {
  const readme = readFileSync(join(trio, "README.md"), "utf8");
  const script = [...readme.matchAll(/```sh\n([\s\S]*?)```/g)]
    .map((match) => match[1] ?? "")
    .find((text) => text.includes("create-trio") && text.includes("trio-runtime-"));
  if (script === undefined) throw new Error("README new application steps were not found");
  const blocks = [...script.matchAll(/<< 'EOF'\n([\s\S]*?)EOF/g)].map((match) => match[1] ?? "");
  const version = (JSON.parse(readFileSync(join(trio, "package.json"), "utf8")) as { version: string }).version;
  assert.deepEqual(blocks, [releaseWorkspaceYaml(version)]);
  const template = readFileSync(join(trio, "template/app/pnpm-workspace.yaml"), "utf8");
  assert.match(template, new RegExp(`"@trio/runtime": "${version}"`));
});

test("create-trio copies every installed trio tarball into the app", () => {
  const runner = tempDir();
  const parent = tempDir();
  const app = join(parent, "demo");
  const bin = tempDir();
  const specs = {
    trio: "/tmp/trio-0.3.1.tgz",
    "@trio/runtime": "https://example.test/trio-runtime-0.3.1.tgz",
    "@trio/gate": "http://127.0.0.1/trio-gate-0.3.1.tgz",
  };
  writeFileSync(
    join(runner, "package.json"),
    `${JSON.stringify({ dependencies: { ...specs, yaml: "^2.8.1" } })}\n`,
  );
  try {
    assert.equal(createApp(app, fakePnpm(bin, "10.33.4"), runner), 0);
    const pkg = JSON.parse(readFileSync(join(app, "package.json"), "utf8")) as { dependencies: Record<string, string> };
    assert.equal(pkg.dependencies.trio, specs.trio);
    assert.equal(pkg.dependencies["@trio/runtime"], specs["@trio/runtime"]);
    assert.equal(pkg.dependencies["@trio/gate"], specs["@trio/gate"]);
    assert.equal(pkg.dependencies.yaml, undefined);
  } finally {
    rmSync(runner, { recursive: true, force: true });
    rmSync(parent, { recursive: true, force: true });
    rmSync(bin, { recursive: true, force: true });
  }
});

test("create-trio pins the release tarball installed in the current folder", () => {
  const runner = tempDir();
  const parent = tempDir();
  const app = join(parent, "demo");
  const bin = tempDir();
  const spec = "/tmp/trio-0.3.1.tgz";
  writeFileSync(join(runner, "package.json"), `${JSON.stringify({ dependencies: { trio: spec } })}\n`);
  try {
    assert.equal(createApp(app, fakePnpm(bin, "10.33.4"), runner), 0);
    const pkg = JSON.parse(readFileSync(join(app, "package.json"), "utf8")) as { dependencies: Record<string, string> };
    assert.equal(pkg.dependencies.trio, spec);
    const workspace = readFileSync(join(app, "pnpm-workspace.yaml"), "utf8");
    assert.equal(workspace.includes("trio:"), false);
    assert.equal(workspace.includes("cpu-features: false"), true);
  } finally {
    rmSync(runner, { recursive: true, force: true });
    rmSync(parent, { recursive: true, force: true });
    rmSync(bin, { recursive: true, force: true });
  }
});

function spawnInstall(dir: string, env: NodeJS.ProcessEnv): { readonly status: number | null; readonly output: string } {
  const result = spawnSync("sh", ["-c", readmeScript()], { cwd: dir, encoding: "utf8", env });
  return { status: result.status, output: `${result.stdout ?? ""}\n${result.stderr ?? ""}` };
}
