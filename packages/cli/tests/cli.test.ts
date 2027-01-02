import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";

import { parse, stringify } from "yaml";

import { migrate } from "../../../migrations/0.1.0.ts";
import { envWithPnpmStore } from "../../../platform/gate/src/pnpm-store.ts";
import { releaseWorkspaceYaml } from "../../../platform/gate/src/runtime-pack.ts";
import { spawnText } from "../../../platform/gate/src/spawn-text.ts";
import { addTeam } from "../src/add-team.ts";
import { appOverlayProblems, check, configGate } from "../src/check.ts";
import { tarballPackageVersion } from "../src/gate-pack.ts";
import { appGitignore, createApp, NEUTRAL_OWNER } from "../src/new-app.ts";
import { missingReadmePaths } from "../src/readme-paths.ts";
import { upgrade } from "../src/upgrade.ts";
import { trioRootFrom, trioVersion } from "../src/version.ts";
import { headCommit, pinnedRefEnv } from "./pinned-ref.ts";

const trio = trioRootFrom(import.meta.url);
const version = trioVersion(trio);
const versionPattern = version.replaceAll(".", "\\.");

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "trio-app-"));
}

test("create-trio writes a pinned app and refuses a second copy", () => {
  const dir = tempDir();
  const previous = tempDir();
  try {
    const previousUrl = "https://github.com/example-owner/example-app.git";
    assert.equal(createApp(previous, process.env, previous, { app: "example-app", repo: previousUrl, owner: "example-owner" }), 0);
    const previousConfig = readFileSync(join(previous, "trio.config.yaml"), "utf8");
    assert.equal(previousConfig.includes(previousUrl), true);
    assert.equal(createApp(dir, process.env, previous), 0);
    const config = readFileSync(join(dir, "trio.config.yaml"), "utf8");
    assert.match(config, new RegExp(`trio: "${versionPattern}"`));
    assert.match(config, /extends: trio\/defaults/);
    assert.doesNotMatch(config, /__TRIO_VERSION__/);
    const expectedName = basename(dir).toLowerCase();
    const written = parse(config) as { app: string; git: { url: string } };
    assert.equal(written.app, expectedName);
    assert.equal(written.git.url, "https://example.invalid/" + expectedName + ".git");
    assert.equal(config.includes(previousUrl), false);
    assert.equal(config.includes("example-owner"), false);
    assert.equal(config.includes("example-app"), false);
    assert.match(config, new RegExp(`^app: ${basename(dir).toLowerCase()}$`, "m"));
    assert.match(config, new RegExp(`login: ${NEUTRAL_OWNER}`));
    assert.match(config, new RegExp(`url: "https://example\\.invalid/${basename(dir).toLowerCase()}\\.git"`));
    const workflow = readFileSync(join(dir, ".github/workflows/gate.yml"), "utf8");
    assert.match(workflow, new RegExp(`uses: gwasan/trio/\\.github/workflows/gate-reusable\\.yml@v${versionPattern}`));
    assert.match(readFileSync(join(dir, "CODEOWNERS"), "utf8"), /Placeholder owner: @app-owner/);
    assert.match(readFileSync(join(dir, "CODEOWNERS"), "utf8"), new RegExp(`/\\.github/ @${NEUTRAL_OWNER}`));
    assert.equal(existsSync(join(dir, "apis")), false);
    assert.equal(existsSync(join(dir, "screens")), false);
    assert.match(readFileSync(join(dir, "pnpm-workspace.yaml"), "utf8"), /apps\/\*\/\*/);
    assert.equal(existsSync(join(dir, ".npmrc")), true);
    assert.equal(existsSync(join(dir, ".gitignore")), true);
    const ignore = readFileSync(join(dir, ".gitignore"), "utf8");
    assert.equal(ignore, appGitignore);
    assert.equal(readFileSync(join(trio, "template/app/.gitignore"), "utf8"), appGitignore);
    assert.equal(createApp(dir), 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(previous, { recursive: true, force: true });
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
    assert.match(owners, new RegExp(`/apps/payments/ @${NEUTRAL_OWNER}`));
    assert.match(owners, new RegExp(`/specs/payments/ @${NEUTRAL_OWNER}`));
    assert.match(owners, new RegExp(`/config/teams/payments/ @${NEUTRAL_OWNER}`));
    for (const relative of [
      "apps/payments/api/src/index.ts",
      "apps/payments/api/src/public.ts",
      "apps/payments/api/tests/entry.test.ts",
      "apps/payments/web/src/index.ts",
      "apps/payments/web/src/public.ts",
      "apps/payments/web/tests/entry.test.ts",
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

test("read-config accepts a generated app after trio add team x5", () => {
  const dir = tempDir();
  try {
    assert.equal(createApp(dir), 0);
    assert.equal(addTeam("x5", dir), 0);
    const output = execFileSync(process.execPath, [join(trio, "deploy/aws/read-config.mjs"), join(dir, "trio.config.yaml")], {
      encoding: "utf8",
    });
    const config = JSON.parse(output) as { teams: string[]; app_name: string; region: string };
    assert.deepEqual(config.teams, ["x5"]);
    assert.equal(config.app_name, basename(dir).toLowerCase());
    assert.equal(config.region, "ap-southeast-2");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function gitHubFilterMatches(pattern: string, value: string): boolean {
  let source = "^";
  for (let index = 0; index < pattern.length; index += 1) {
    if (pattern.startsWith("**", index)) {
      source += ".*";
      index += 1;
      continue;
    }
    const char = pattern[index] ?? "";
    if (char === "*") {
      source += "[^/]*";
      continue;
    }
    if (char === "[") {
      const end = pattern.indexOf("]", index + 1);
      if (end < 0) return false;
      source += pattern.slice(index, end + 1);
      index = end;
      continue;
    }
    if (char === "+" || char === "?") {
      source += char;
      continue;
    }
    source += char.replace(/[\\^$.|{}()]/g, "\\$&");
  }
  return new RegExp(`${source}$`).test(value);
}

test("the release tag publishes the trio, runtime, and gate tarballs", () => {
  const release = readFileSync(join(trio, ".github/workflows/release.yml"), "utf8");
  const patterns = [...release.matchAll(/- "([^"]+)"/g)].map((match) => match[1] ?? "");
  assert.equal(gitHubFilterMatches("v[12].[0-9]+.[0-9]+", "v1.10.1"), true);
  assert.equal(gitHubFilterMatches("v[12].[0-9]+.[0-9]+", "v3.0.0"), false);
  assert.equal(
    patterns.some((pattern) => gitHubFilterMatches(pattern, "v0.1.0")),
    true,
  );
  assert.equal(
    patterns.some((pattern) => gitHubFilterMatches(pattern, "v0.2.0")),
    true,
  );
  assert.equal(
    patterns.some((pattern) => gitHubFilterMatches(pattern, `v${version}`)),
    true,
  );
  assert.match(release, /contents: write/);
  assert.match(release, /verify-release-tag\.ts/);
  assert.match(release, /pack-release\.ts release/);
  assert.match(release, /test -f "release\/trio-\$\{version\}\.tgz"/);
  assert.match(release, /test -f "release\/trio-runtime-\$\{version\}\.tgz"/);
  assert.match(release, /test -f "release\/trio-gate-\$\{version\}\.tgz"/);
  assert.match(release, /gh release create "\$GITHUB_REF_NAME"/);
  assert.doesNotMatch(release, /npm publish/);
  assert.deepEqual(releaseGateProblems(release), []);
  const scripts = JSON.parse(readFileSync(join(trio, "package.json"), "utf8")) as { scripts: { gate: string } };
  assert.equal(scripts.scripts.gate, "node --experimental-strip-types packages/cli/src/check.ts");
  assert.match(readFileSync(join(trio, "template/app/package.json"), "utf8"), /github:gwasan\/trio#v__TRIO_VERSION__/);
  execFileSync(process.execPath, ["--experimental-strip-types", "scripts/verify-release-tag.ts"], {
    cwd: trio,
    env: { ...process.env, GITHUB_REF_NAME: `v${version}` },
    stdio: "pipe",
  });
  assert.throws(
    () =>
      execFileSync(process.execPath, ["--experimental-strip-types", "scripts/verify-release-tag.ts"], {
        cwd: trio,
        env: { ...process.env, GITHUB_REF_NAME: "v9.9.9" },
        stdio: "pipe",
      }),
    new RegExp(`must be v${versionPattern}`),
  );
});

const tarballLimit = 2 * 1024 * 1024;

test("the packed release tarballs ship no test files, tests directories, or fixtures", () => {
  const destination = tempDir();
  try {
    execFileSync(process.execPath, ["--experimental-strip-types", "scripts/pack-release.ts", destination], {
      cwd: trio,
      stdio: "pipe",
    });
    for (const name of [`trio-${version}.tgz`, `trio-runtime-${version}.tgz`, `trio-gate-${version}.tgz`]) {
      const listing = execFileSync("tar", ["-tzf", join(destination, name)], { encoding: "utf8" });
      const shipped = listing.split("\n").filter((line) => line !== "");
      const blocked = shipped.filter((line) => {
        const rel = line.startsWith("package/") ? line.slice("package/".length) : line;
        if (rel === "config/stacks" || rel.startsWith("config/stacks/")) return false;
        return (
          rel.endsWith(".test.ts") ||
          rel.includes("/tests/") ||
          rel.endsWith("/tests") ||
          rel.includes("/fixtures/") ||
          rel.endsWith("/fixtures")
        );
      });
      assert.deepEqual(blocked, [], `${name} ships ${blocked.join(", ")}`);
    }
  } finally {
    rmSync(destination, { recursive: true, force: true });
  }
});

test("the packed trio tarball ships each stack scaffold entry test", () => {
  const destination = tempDir();
  try {
    execFileSync(process.execPath, ["--experimental-strip-types", "scripts/pack-release.ts", destination], {
      cwd: trio,
      stdio: "pipe",
    });
    const listing = execFileSync("tar", ["-tzf", join(destination, `trio-${version}.tgz`)], { encoding: "utf8" });
    const shipped = new Set(listing.split("\n").filter((line) => line !== ""));
    for (const stack of ["nextjs", "nestjs"]) {
      const entry = `package/config/stacks/${stack}/tests/entry.test.ts`;
      assert.equal(shipped.has(entry), true, entry);
    }
  } finally {
    rmSync(destination, { recursive: true, force: true });
  }
});

test("a Next.js team entry test matches the stack exports and typechecks", () => {
  const dir = tempDir();
  const link = join(dir, "node_modules/trio");
  const types = join(dir, "node_modules/@types/node");
  try {
    assert.equal(createApp(dir), 0);
    assert.equal(addTeam("catalog", dir, "nextjs"), 0);
    mkdirSync(join(dir, "node_modules/@types"), { recursive: true });
    if (!existsSync(link)) symlinkSync(trio, link, "dir");
    if (!existsSync(types)) symlinkSync(join(trio, "node_modules/@types/node"), types, "dir");
    const entry = readFileSync(join(dir, "apps/catalog/web/tests/entry.test.ts"), "utf8");
    assert.match(entry, /import \{ health, team, title \} from "\.\.\/src\/index\.ts"/);
    assert.doesNotMatch(entry, /renderScreen/);
    const result = spawnSync(join(trio, "node_modules/.bin/tsc"), ["--noEmit", "-p", join(dir, "apps/catalog/web/tsconfig.json")], {
      cwd: dir,
      encoding: "utf8",
    });
    assert.equal(result.status, 0, `${result.stdout ?? ""}\n${result.stderr ?? ""}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the release tarballs exclude deploy tool binaries and stay under 2 MiB", () => {
  const markerDir = join(trio, "deploy/aws/.tools");
  const marker = join(markerDir, "qa-marker");
  const destination = tempDir();
  mkdirSync(markerDir, { recursive: true });
  writeFileSync(marker, "packed-by-mistake\n");
  try {
    execFileSync(process.execPath, ["--experimental-strip-types", "scripts/pack-release.ts", destination], {
      cwd: trio,
      stdio: "pipe",
    });
    for (const name of [`trio-${version}.tgz`, `trio-runtime-${version}.tgz`, `trio-gate-${version}.tgz`]) {
      const tarball = join(destination, name);
      const listing = execFileSync("tar", ["-tzf", tarball], { encoding: "utf8" });
      assert.doesNotMatch(listing, /\.tools/, name);
      const bytes = statSync(tarball).size;
      assert.ok(bytes < tarballLimit, `${name} is ${bytes} bytes`);
    }
  } finally {
    rmSync(marker, { force: true });
    rmSync(destination, { recursive: true, force: true });
  }
});

const packedTeams = ["alpha", "bravo", "charlie", "delta", "echo"];

function readPackedConfig(script: string, file: string): { status: number; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [script, file], { encoding: "utf8" });
  return { status: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
}

function writeReleaseRunner(runner: string): void {
  writeFileSync(join(runner, "package.json"), `${JSON.stringify({ name: "trio-runner", private: true })}\n`);
  // Same workspace the README "New application" block writes. Without allowBuilds,
  // pnpm 12 exits ERR_PNPM_IGNORED_BUILDS because esbuild's install script is not approved.
  writeFileSync(join(runner, "pnpm-workspace.yaml"), releaseWorkspaceYaml(version));
}

test("packed create-trio and five teams load, and bad configs fail", () => {
  const packed = tempDir();
  const runner = tempDir();
  const app = tempDir();
  try {
    execFileSync("pnpm", ["pack", "--pack-destination", packed], { cwd: trio, stdio: "pipe" });
    const tarball = join(packed, `trio-${version}.tgz`);
    writeReleaseRunner(runner);
    execFileSync("pnpm", ["add", tarball], { cwd: runner, stdio: "pipe" });
    execFileSync("pnpm", ["exec", "create-trio", app], { cwd: runner, stdio: "pipe" });
    for (const name of packedTeams) {
      execFileSync("pnpm", ["exec", "trio", "add", "team", name, "--dir", app], { cwd: runner, stdio: "pipe" });
    }
    const appPackage = JSON.parse(readFileSync(join(app, "package.json"), "utf8")) as {
      dependencies: Record<string, string>;
    };
    delete appPackage.dependencies.trio;
    writeFileSync(join(app, "package.json"), `${JSON.stringify(appPackage, null, 2)}\n`);
    execFileSync("pnpm", ["add", "-w", tarball], { cwd: app, stdio: "pipe" });
    const script = join(app, "node_modules/trio/deploy/aws/read-config.mjs");
    assertInstalledReadConfig(script, app);
    const configFile = join(app, "trio.config.yaml");
    const loaded = readPackedConfig(script, configFile);
    assert.equal(loaded.status, 0, loaded.stderr);
    const config = JSON.parse(loaded.stdout) as { teams: string[]; region: string };
    assert.deepEqual(config.teams, packedTeams);
    const edited = readFileSync(configFile, "utf8").replace("region: ap-southeast-2", "region: us-east-1");
    assert.notEqual(edited, readFileSync(configFile, "utf8"));
    const changedFile = join(app, "changed.yaml");
    writeFileSync(changedFile, edited);
    const changed = readPackedConfig(script, changedFile);
    assert.equal(changed.status, 0, changed.stderr);
    assert.notEqual(changed.stdout, loaded.stdout);
    assert.match(changed.stdout, /us-east-1/);
    const missing = readPackedConfig(script, join(app, "missing.yaml"));
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /Fix:/);
    assert.doesNotMatch(missing.stderr, /ENOENT/);
    const brokenFile = join(app, "broken.yaml");
    writeFileSync(brokenFile, "teams: [\n");
    const broken = readPackedConfig(script, brokenFile);
    assert.notEqual(broken.status, 0);
    assert.match(broken.stderr, /Fix:/);
    const emptyFile = join(app, "empty.yaml");
    writeFileSync(emptyFile, "");
    const empty = readPackedConfig(script, emptyFile);
    assert.notEqual(empty.status, 0);
    assert.match(empty.stderr, /Fix:/);
    const document = parse(readFileSync(configFile, "utf8")) as { teams: string[] };
    document.teams = [];
    const emptyTeams = join(app, "empty-teams.yaml");
    writeFileSync(emptyTeams, stringify(document));
    const noTeams = readPackedConfig(script, emptyTeams);
    assert.notEqual(noTeams.status, 0);
    assert.match(noTeams.stderr, /Fix:/);
    assert.match(noTeams.stderr, /teams/);
    const duplicateFile = join(app, "duplicate.yaml");
    writeFileSync(duplicateFile, "region: ap-southeast-2\nregion: us-east-1\n");
    const duplicate = readPackedConfig(script, duplicateFile);
    assert.notEqual(duplicate.status, 0);
    assert.match(duplicate.stderr, /Fix:/);
    assert.match(duplicate.stderr, /unique/);
  } finally {
    rmSync(packed, { recursive: true, force: true });
    unlinkInstalledTrio(runner);
    rmSync(runner, { recursive: true, force: true });
    unlinkInstalledTrio(app);
    rmSync(app, { recursive: true, force: true });
  }
});

function unlinkInstalledTrio(root: string): void {
  const link = join(root, "node_modules/trio");
  try {
    if (lstatSync(link).isSymbolicLink()) unlinkSync(link);
  } catch {
    return;
  }
}

function assertInstalledReadConfig(script: string, app: string): void {
  const resolved = realpathSync(script);
  const source = realpathSync(join(trio, "deploy/aws/read-config.mjs"));
  const modules = realpathSync(join(app, "node_modules"));
  assert.notEqual(resolved, source, "read-config resolved to the repo source");
  assert.ok(resolved.startsWith(`${modules}/`), `read-config resolved to ${resolved}, outside ${modules}`);
}

test("repo read-config is not the installed package script", () => {
  const app = tempDir();
  try {
    mkdirSync(join(app, "node_modules"), { recursive: true });
    assert.throws(
      () => assertInstalledReadConfig(join(trio, "deploy/aws/read-config.mjs"), app),
      /repo source/,
    );
  } finally {
    rmSync(app, { recursive: true, force: true });
  }
});

test("every path the README names exists", () => {
  const readme = readFileSync(join(trio, "README.md"), "utf8");
  assert.deepEqual(missingReadmePaths(readme, trio), []);
});

test("a README path with a missing first folder fails", () => {
  const readme = `${readFileSync(join(trio, "README.md"), "utf8")}\nSee \`docs/qa-bogus-path/missing.md\`.\n`;
  assert.ok(missingReadmePaths(readme, trio).includes("docs/qa-bogus-path/missing.md"));
});

test("an unversioned GitHub Action name is not a missing README path", () => {
  const readme = `${readFileSync(join(trio, "README.md"), "utf8")}\nSee \`actions/checkout\`.\n`;
  assert.equal(missingReadmePaths(readme, trio).includes("actions/checkout"), false);
});

test("a viewport size list is not a missing README path", () => {
  const readme = `${readFileSync(join(trio, "README.md"), "utf8")}\nPlaywright 360/390/1280\n`;
  assert.equal(missingReadmePaths(readme, trio).includes("360/390/1280"), false);
});

test("a README path with dotdot other than ../example-app fails", () => {
  const readme = `${readFileSync(join(trio, "README.md"), "utf8")}\nSee \`docs/../nope.md\`.\n`;
  assert.ok(missingReadmePaths(readme, trio).includes("docs/../nope.md"));
});

function releaseGateProblems(workflow: string): string[] {
  const steps = workflow.split(/\n {6}- name: /).slice(1);
  const packIndex = steps.findIndex((step) => step.includes("pack-release.ts"));
  const publishIndex = steps.findIndex((step) => step.includes("gh release create"));
  const verifyIndex = steps.findIndex((step) => step.includes("verify-release-tag.ts"));
  const problems: string[] = [];
  if (verifyIndex < 0 || packIndex < 0 || publishIndex < 0 || verifyIndex > packIndex) {
    problems.push("order");
  }
  if (/^\s*run: pnpm gate\s*$/m.test(workflow)) problems.push("duplicate-gate");
  const pack = steps[packIndex] ?? "";
  if (/continue-on-error\s*:/.test(pack)) problems.push("continue-on-error");
  if (/^\s*if\s*:/m.test(pack)) problems.push("if");
  return problems;
}

test("the release pack step rejects continue-on-error", () => {
  const release = readFileSync(join(trio, ".github/workflows/release.yml"), "utf8");
  const planted = release.replace(
    "      - name: Pack tarballs\n        run: node --experimental-strip-types scripts/pack-release.ts release\n",
    "      - name: Pack tarballs\n        continue-on-error: true\n        run: node --experimental-strip-types scripts/pack-release.ts release\n",
  );
  assert.notEqual(planted, release);
  assert.ok(releaseGateProblems(planted).includes("continue-on-error"));
});

test("the release pack step rejects an if condition", () => {
  const release = readFileSync(join(trio, ".github/workflows/release.yml"), "utf8");
  const planted = release.replace(
    "      - name: Pack tarballs\n        run: node --experimental-strip-types scripts/pack-release.ts release\n",
    "      - name: Pack tarballs\n        if: false\n        run: node --experimental-strip-types scripts/pack-release.ts release\n",
  );
  assert.notEqual(planted, release);
  assert.ok(releaseGateProblems(planted).includes("if"));
});

test("apps install the agent runtime from the runtime package", () => {
  const readme = readFileSync(join(trio, "README.md"), "utf8");
  assert.match(readme, /The `trio` package does not include the agent runtime/);
  assert.match(readme, /@trio\/runtime/);
  assert.match(readme, new RegExp(`trio-runtime-${versionPattern}\\.tgz`));
  const pkg = JSON.parse(readFileSync(join(trio, "package.json"), "utf8")) as { files: string[] };
  assert.equal(
    pkg.files.some((entry) => entry === "spikes" || entry.startsWith("spikes/")),
    false,
  );
  const app = JSON.parse(readFileSync(join(trio, "template/app/package.json"), "utf8")) as {
    dependencies: Record<string, string>;
  };
  assert.deepEqual(Object.keys(app.dependencies), ["trio"]);
  assert.match(readFileSync(join(trio, "scripts/pack-release.ts"), "utf8"), /"\.\/agent": "\.\/agent\/index\.js"/);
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

test("upgrade moves apis and screens into apps and bumps the pin", async () => {
  const dir = tempDir();
  try {
    assert.equal(createApp(dir), 0);
    const config = join(dir, "trio.config.yaml");
    writeFileSync(config, readFileSync(config, "utf8").replaceAll(version, "0.0.0"));
    const workflow = join(dir, ".github/workflows/gate.yml");
    writeFileSync(workflow, readFileSync(workflow, "utf8").replaceAll(`@v${version}`, "@v0.0.0"));
    writeFileSync(join(dir, "KEEP.txt"), "keep\n");
    const kept = new Map([["KEEP.txt", "keep\n"]]);
    assert.deepEqual([...migrate(kept)], [...kept]);
    mkdirSync(join(dir, "apis/payments/src"), { recursive: true });
    mkdirSync(join(dir, "screens/payments/src"), { recursive: true });
    const source = 'export const team = "payments";\n';
    writeFileSync(join(dir, "apis/payments/src/index.ts"), source);
    writeFileSync(join(dir, "apis/.gitkeep"), "");
    writeFileSync(join(dir, "screens/payments/src/index.ts"), source);
    writeFileSync(join(dir, "pnpm-workspace.yaml"), 'packages:\n  - "apis/*"\n  - "screens/*"\n');
    writeFileSync(join(dir, "deploy/Dockerfile"), "COPY apis ./apis\nCOPY screens ./screens\nRUN pnpm install --ignore-scripts\n");
    writeFileSync(join(dir, "CODEOWNERS"), "/apis/payments/ @gwasan\n/screens/payments/ @gwasan\n");
    const moved = migrate(
      new Map([
        ["KEEP.txt", "keep\n"],
        ["apis/payments/src/index.ts", source],
        ["screens/payments/src/index.ts", source],
        ["apis/.gitkeep", ""],
        ["pnpm-workspace.yaml", 'packages:\n  - "apis/*"\n  - "screens/*"\n'],
        ["CODEOWNERS", "/apis/payments/ @gwasan\n/screens/payments/ @gwasan\n"],
      ]),
    );
    assert.equal(moved.get("apps/payments/api/src/index.ts"), source);
    assert.equal(moved.get("apps/payments/web/src/index.ts"), source);
    assert.equal(moved.has("apis/.gitkeep"), false);
    assert.equal(moved.has("apis/payments/src/index.ts"), false);
    assert.match(moved.get("pnpm-workspace.yaml") ?? "", /apps\/\*\/\*/);
    assert.match(moved.get("pnpm-workspace.yaml") ?? "", /allowBuilds:\n {2}trio: true/);
    assert.equal(moved.get("CODEOWNERS"), "/apps/payments/api/ @gwasan\n/apps/payments/web/ @gwasan\n");
    const ledger = 'import { health } from "../../../apis/billing/src/public.ts";\nexport const probe = health;\n';
    const internal = 'import { health } from "../../../apis/billing/src/index.ts";\nexport const probe = health;\n';
    const imports = migrate(
      new Map([
        ["screens/ledger/src/index.ts", ledger],
        ["screens/ledger/src/other.ts", internal],
        ["apis/billing/src/public.ts", "export {};\n"],
        ["apis/billing/src/index.ts", 'export function health(): { readonly status: "ok" } {\n  return { status: "ok" };\n}\n'],
      ]),
    );
    assert.equal(
      imports.get("apps/ledger/web/src/index.ts"),
      'import { health } from "../../../billing/api/src/public.ts";\nexport const probe = health;\n',
    );
    const other = imports.get("apps/ledger/web/src/other.ts") ?? "";
    assert.match(other, /from "\.\.\/\.\.\/\.\.\/billing\/api\/src\/index\.ts"/);
    assert.match(other, /Fix: change \.\.\/\.\.\/\.\.\/billing\/api\/src\/index\.ts to \.\.\/\.\.\/\.\.\/billing\/api\/src\/public\.ts/);
    assert.equal(other.includes("apps/billing"), false);
    assert.equal(await upgrade("0.1.0", dir), 0);
    assert.equal(readFileSync(join(dir, "KEEP.txt"), "utf8"), "keep\n");
    assert.equal(readFileSync(join(dir, "apps/payments/api/src/index.ts"), "utf8"), source);
    assert.equal(readFileSync(join(dir, "apps/payments/web/src/index.ts"), "utf8"), source);
    assert.equal(existsSync(join(dir, "apis")), false);
    assert.equal(existsSync(join(dir, "screens")), false);
    const workspace = readFileSync(join(dir, "pnpm-workspace.yaml"), "utf8");
    assert.match(workspace, /apps\/\*\/\*/);
    assert.match(workspace, /allowBuilds:\n {2}trio: true/);
    const dockerfile = readFileSync(join(dir, "deploy/Dockerfile"), "utf8");
    assert.match(dockerfile, /COPY apps \.\/apps/);
    assert.equal(dockerfile.includes("screens"), false);
    assert.equal(dockerfile.includes("ignore-scripts"), false);
    assert.equal(readFileSync(join(dir, "CODEOWNERS"), "utf8"), "/apps/payments/api/ @gwasan\n/apps/payments/web/ @gwasan\n");
    assert.match(readFileSync(config, "utf8"), /trio: "0\.1\.0"/);
    assert.match(readFileSync(workflow, "utf8"), /@v0\.1\.0/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a plain package typechecks every stack public file", () => {
  const dir = tempDir();
  const link = join(dir, "node_modules/trio");
  const types = join(dir, "node_modules/@types/node");
  try {
    assert.equal(createApp(dir), 0);
    assert.equal(addTeam("payments", dir), 0);
    assert.equal(addTeam("billing", dir, "nestjs"), 0);
    assert.equal(addTeam("catalog", dir, "nextjs"), 0);
    mkdirSync(join(dir, "node_modules/@types"), { recursive: true });
    if (!existsSync(link)) symlinkSync(trio, link, "dir");
    if (!existsSync(types)) symlinkSync(join(trio, "node_modules/@types/node"), types, "dir");
    const entry = join(dir, "apps/payments/web/src/index.ts");
    writeFileSync(
      entry,
      `import "../../../billing/api/src/public.ts";\nimport "../../../catalog/web/src/public.ts";\n${readFileSync(entry, "utf8")}`,
    );
    const result = spawnSync(join(trio, "node_modules/.bin/tsc"), ["--noEmit", "-p", join(dir, "apps/payments/web/tsconfig.json")], {
      cwd: dir,
      encoding: "utf8",
    });
    assert.equal(result.status, 0, `${result.stdout ?? ""}\n${result.stderr ?? ""}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("upgrade recomputes a cross-team import, moves a binary, and the gate passes", { timeout: 180_000 }, async () => {
  const dir = tempDir();
  const link = join(dir, "node_modules/trio");
  const types = join(dir, "node_modules/@types/node");
  const previous = process.env.TRIO_JSONSCHEMA_BIN;
  try {
    assert.equal(createApp(dir), 0);
    mkdirSync(join(dir, "node_modules/@types"), { recursive: true });
    symlinkSync(trio, link, "dir");
    symlinkSync(join(trio, "node_modules/@types/node"), types, "dir");
    assert.equal(addTeam("billing", dir), 0);
    assert.equal(addTeam("ledger", dir, "nextjs"), 0);
    mkdirSync(join(dir, "apis"), { recursive: true });
    mkdirSync(join(dir, "screens"), { recursive: true });
    renameSync(join(dir, "apps/billing/api"), join(dir, "apis/billing"));
    renameSync(join(dir, "apps/billing/web"), join(dir, "screens/billing"));
    renameSync(join(dir, "apps/ledger/api"), join(dir, "apis/ledger"));
    renameSync(join(dir, "apps/ledger/web"), join(dir, "screens/ledger"));
    const entry = join(dir, "screens/ledger/src/index.ts");
    writeFileSync(entry, `import "../../../apis/billing/src/public.ts";\n${readFileSync(entry, "utf8")}`);
    const icon = readFileSync(join(dir, "screens/ledger/public/favicon.ico"));
    assert.ok(icon.includes(0));
    const config = join(dir, "trio.config.yaml");
    writeFileSync(config, readFileSync(config, "utf8").replaceAll(version, "0.0.0"));
    const workflow = join(dir, ".github/workflows/gate.yml");
    writeFileSync(workflow, readFileSync(workflow, "utf8").replaceAll(`@v${version}`, "@v0.0.0"));
    assert.equal(await upgrade(version, dir), 0);
    const upgraded = readFileSync(join(dir, "apps/ledger/web/src/index.ts"), "utf8");
    assert.match(upgraded, /import "\.\.\/\.\.\/\.\.\/billing\/api\/src\/public\.ts"/);
    assert.equal(upgraded.includes("apis/"), false);
    assert.equal(upgraded.includes("apps/billing"), false);
    assert.equal(existsSync(join(dir, "screens")), false);
    assert.equal(existsSync(join(dir, "apis")), false);
    assert.ok(readFileSync(join(dir, "apps/ledger/web/public/favicon.ico")).equals(icon));
    assert.equal(existsSync(join(dir, "apps/ledger/web/public/icon.png")), true);
    const schema = join(trio, ".venv/bin/check-jsonschema");
    if (existsSync(schema)) process.env.TRIO_JSONSCHEMA_BIN = schema;
    assert.equal(check(dir), 0);
  } finally {
    if (previous === undefined) delete process.env.TRIO_JSONSCHEMA_BIN;
    else process.env.TRIO_JSONSCHEMA_BIN = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runtime, gate, and trio share one version", () => {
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

test("packed trio check passes on a generated app with a team", () => {
  const packed = tempDir();
  const runner = tempDir();
  const app = tempDir();
  try {
    execFileSync("pnpm", ["pack", "--pack-destination", packed], { cwd: trio, stdio: "pipe" });
    const tarball = join(packed, `trio-${version}.tgz`);
    writeReleaseRunner(runner);
    execFileSync("pnpm", ["add", tarball], { cwd: runner, stdio: "pipe" });
    execFileSync("pnpm", ["exec", "create-trio", app], { cwd: runner, stdio: "pipe" });
    execFileSync("pnpm", ["exec", "trio", "add", "team", "payments", "--dir", app], { cwd: runner, stdio: "pipe" });
    const appPackage = JSON.parse(readFileSync(join(app, "package.json"), "utf8")) as {
      dependencies: Record<string, string>;
    };
    delete appPackage.dependencies.trio;
    writeFileSync(join(app, "package.json"), `${JSON.stringify(appPackage, null, 2)}\n`);
    execFileSync("pnpm", ["add", "-w", tarball], { cwd: app, stdio: "pipe" });
    const installed = realpathSync(join(app, "node_modules"));
    const scanner = realpathSync(join(app, "node_modules/trio/dist/platform/gate/src/constructor-scan.js"));
    assert.ok(scanner.startsWith(`${installed}/`), scanner);
    assert.equal(existsSync(join(app, "node_modules/trio/spikes/runtime/src/check-timers.ts")), false);
    assert.equal(existsSync(join(app, "node_modules/trio/dist/spikes/runtime/src/check-timers.js")), true);
    const schema = join(trio, ".venv/bin/check-jsonschema");
    const env = { ...process.env };
    if (existsSync(schema)) env.TRIO_JSONSCHEMA_BIN = schema;
    const result = spawnSync("pnpm", ["exec", "trio", "check"], { cwd: app, encoding: "utf8", env, timeout: 90_000 });
    assert.equal(result.status, 0, `${result.stdout ?? ""}\n${result.stderr ?? ""}`);
    assert.match(result.stdout ?? "", /imports: ok/);
    assert.match(result.stdout ?? "", /check: ok/);
  } finally {
    rmSync(packed, { recursive: true, force: true });
    unlinkInstalledTrio(runner);
    rmSync(runner, { recursive: true, force: true });
    unlinkInstalledTrio(app);
    rmSync(app, { recursive: true, force: true });
  }
});

function readmeTagInstall(): { readonly script: string; readonly version: string } {
  const readme = readFileSync(join(trio, "README.md"), "utf8");
  const script = [...readme.matchAll(/```sh\n([\s\S]*?)```/g)]
    .map((match) => match[1] ?? "")
    .find((text) => text.includes("github:gwasan/trio#v"));
  const pinned = /pnpm add github:gwasan\/trio#v(\d+\.\d+\.\d+)/.exec(script ?? "")?.[1];
  if (script === undefined || pinned === undefined) throw new Error("README tag install steps were not found");
  return { script, version: pinned };
}

function pnpmBinDir(version: string, dir: string): string {
  execFileSync("npm", ["install", "--silent", "--prefix", dir, `pnpm@${version}`], { stdio: "pipe" });
  return join(dir, "node_modules/.bin");
}

/** pnpm 12 keeps the github: pin. pnpm 10 records a private GitHub repo as the git URL. */
function recordedTrioPin(spec: string | undefined, version: string): boolean {
  if (spec === `github:gwasan/trio#v${version}`) return true;
  return spec === "git+https://github.com/gwasan/trio.git" || spec === `git+https://github.com/gwasan/trio.git#v${version}`;
}

test("the README tag install works on pnpm 10.33.4 and pnpm 12", { timeout: 600_000 }, async () => {
  const { script, version: pinned } = readmeTagInstall();
  assert.equal(pinned, version);
  await Promise.all(
    ["10.33.4", "12.29.0"].map(async (pnpmVersion) => {
      const dir = tempDir();
      const mirror = tempDir();
      const pnpmHome = tempDir();
      try {
        const binDir = pnpmBinDir(pnpmVersion, pnpmHome);
        const env = envWithPnpmStore(
          { ...pinnedRefEnv(mirror), PATH: `${binDir}:${process.env.PATH ?? ""}` },
          join(binDir, "pnpm"),
          join(pnpmHome, "store-shim"),
        );
        const install = await spawnText("sh", ["-c", script], {
          cwd: dir,
          env,
          timeout: 240_000,
          maxBuffer: 20 * 1024 * 1024,
        });
        const output = `${install.stdout}\n${install.stderr}`;
        assert.equal(install.status, 0, `${pnpmVersion}\n${output}`);
        assert.equal(output.includes("ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED"), false, pnpmVersion);
        assert.equal(output.includes("ERR_PNPM_IGNORED_BUILDS"), false, pnpmVersion);
        assert.equal(output.includes("ERR_PNPM_INVALID_VERSION_UNION"), false, pnpmVersion);
        const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as {
          dependencies: Record<string, string>;
        };
        assert.equal(recordedTrioPin(pkg.dependencies.trio, version), true, `${pnpmVersion} ${pkg.dependencies.trio ?? ""}`);
        const lock = readFileSync(join(dir, "pnpm-lock.yaml"), "utf8");
        const sha = headCommit(trio);
        const resolvedToHead =
          lock.includes(`https://codeload.github.com/gwasan/trio/tar.gz/${sha}`) ||
          (lock.includes("https://github.com/gwasan/trio.git") && lock.includes(sha));
        assert.equal(resolvedToHead, true, `${pnpmVersion} lockfile did not resolve gwasan/trio to ${sha}`);
        const installed = JSON.parse(readFileSync(join(dir, "node_modules/trio/package.json"), "utf8")) as { version: string };
        assert.equal(installed.version, version);
        assert.equal(existsSync(join(dir, "node_modules/trio/dist/packages/cli/src/cli.js")), true, pnpmVersion);
      } finally {
        unlinkInstalledTrio(dir);
        rmSync(dir, { recursive: true, force: true });
        rmSync(mirror, { recursive: true, force: true });
        rmSync(pnpmHome, { recursive: true, force: true });
      }
    }),
  );
});

test("a create-trio app installs the tag on pnpm 12", { timeout: 300_000 }, () => {
  const dir = tempDir();
  const mirror = tempDir();
  const pnpmHome = tempDir();
  const fake = tempDir();
  try {
    writeFileSync(join(fake, "pnpm"), "#!/bin/sh\nif [ \"$1\" = \"-v\" ]; then printf '%s\\n' 12.29.0; exit 0; fi\nexit 1\n", { mode: 0o755 });
    const created: NodeJS.ProcessEnv = { ...process.env, PATH: `${fake}:${process.env.PATH ?? ""}` };
    delete created.TRIO_GATE_PACK;
    assert.equal(createApp(dir, created), 0);
    assert.match(readFileSync(join(dir, "pnpm-workspace.yaml"), "utf8"), /"trio@git\+https:\/\/github\.com\/gwasan\/trio\.git": true/);
    const templateLock = readFileSync(join(trio, "template/app/pnpm-lock.yaml"), "utf8");
    assert.equal(templateLock.includes("1f5046c63e7169f1c2f340e1e7742b45dbf3d4a9"), true);
    assert.equal(templateLock.includes("3612d4c46e857090b7ac63ff5670f82652a4d793"), false);
    assert.equal(templateLock.includes("da57f39df9fd4768e3c70336a2d447341525f09a"), false);
    assert.equal(templateLock.includes("e9782df9e06a7086fa08fecda7f8001777348553"), false);
    const createdLock = readFileSync(join(dir, "pnpm-lock.yaml"), "utf8");
    assert.equal(createdLock.includes("codeload.github.com/gwasan/trio"), false);
    assert.match(createdLock, /repo: https:\/\/github\.com\/gwasan\/trio\.git/);
    assert.equal(createdLock.includes(headCommit(trio)), true);
    assert.equal(createdLock.includes("e9782df9e06a7086fa08fecda7f8001777348553"), false);
    assert.equal(createdLock.includes("1f5046c63e7169f1c2f340e1e7742b45dbf3d4a9"), false);
    assert.equal(createdLock.includes("3612d4c46e857090b7ac63ff5670f82652a4d793"), false);
    assert.equal(createdLock.includes("da57f39df9fd4768e3c70336a2d447341525f09a"), false);
    const install = spawnSync("pnpm", ["install"], {
      cwd: dir,
      encoding: "utf8",
      env: { ...pinnedRefEnv(mirror), PATH: `${pnpmBinDir("12.29.0", pnpmHome)}:${process.env.PATH ?? ""}` },
      timeout: 240_000,
      maxBuffer: 20 * 1024 * 1024,
    });
    const output = `${install.stdout ?? ""}\n${install.stderr ?? ""}`;
    assert.equal(install.status, 0, output);
    assert.equal(output.includes("ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED"), false);
    assert.equal(output.includes("codeload.github.com/gwasan/trio"), false);
      const installed = JSON.parse(readFileSync(join(dir, "node_modules/trio/package.json"), "utf8")) as { version: string };
    assert.equal(installed.version, version);
    assert.equal(existsSync(join(dir, "node_modules/trio/dist/packages/cli/src/cli.js")), true);
  } finally {
    unlinkInstalledTrio(dir);
    rmSync(dir, { recursive: true, force: true });
    rmSync(mirror, { recursive: true, force: true });
    rmSync(pnpmHome, { recursive: true, force: true });
    rmSync(fake, { recursive: true, force: true });
  }
});

test("a fresh app installs the commit under test and passes trio check", { timeout: 300_000 }, () => {
  const app = tempDir();
  try {
    const created = spawnSync(process.execPath, [join(trio, "packages/cli/bin/trio.js"), "new", app], {
      cwd: trio,
      encoding: "utf8",
      env: { ...process.env, TRIO_GATE_PACK: "1" },
    });
    assert.equal(created.status, 0, `${created.stdout ?? ""}\n${created.stderr ?? ""}`);
    const pkg = JSON.parse(readFileSync(join(app, "package.json"), "utf8")) as {
      dependencies: Record<string, string>;
    };
    const spec = pkg.dependencies.trio ?? "";
    assert.equal(spec.startsWith("file:"), true, spec);
    assert.equal(spec.includes("github:gwasan/trio"), false, spec);
    assert.equal(tarballPackageVersion(spec), version);
    const initial = spawnSync("pnpm", ["install", "--lockfile-only", "--ignore-scripts", "--config.frozen-lockfile=false"], {
      cwd: app,
      encoding: "utf8",
      env: process.env,
      timeout: 240_000,
    });
    assert.equal(initial.status, 0, String(initial.stdout) + String(initial.stderr));
    const install = spawnSync("pnpm", ["install", "--frozen-lockfile"], {
      cwd: app,
      encoding: "utf8",
      env: process.env,
      timeout: 240_000,
    });
    assert.equal(install.status, 0, `${install.stdout ?? ""}\n${install.stderr ?? ""}`);
    const installedRoot = realpathSync(join(app, "node_modules/trio"));
    const modules = realpathSync(join(app, "node_modules"));
    assert.ok(installedRoot.startsWith(`${modules}/`), installedRoot);
    assert.notEqual(installedRoot, realpathSync(trio));
    const installedPkg = JSON.parse(readFileSync(join(installedRoot, "package.json"), "utf8")) as { version: string };
    assert.equal(installedPkg.version, version);
    const schema = join(trio, ".venv/bin/check-jsonschema");
    const checkEnv = { ...process.env };
    if (existsSync(schema)) checkEnv.TRIO_JSONSCHEMA_BIN = schema;
    const result = spawnSync("pnpm", ["exec", "trio", "check"], {
      cwd: app,
      encoding: "utf8",
      env: checkEnv,
      timeout: 180_000,
    });
    assert.equal(result.status, 0, `${result.stdout ?? ""}\n${result.stderr ?? ""}`);
    assert.match(result.stdout ?? "", /check: ok/);
  } finally {
    unlinkInstalledTrio(app);
    rmSync(app, { recursive: true, force: true });
  }
});

test("trio check rejects an unregistered provider in defaults and in a team config", () => {
  const schema = join(trio, ".venv/bin/check-jsonschema");
  if (existsSync(schema)) process.env.TRIO_JSONSCHEMA_BIN = schema;
  const word = "nope-unknown";
  const logs: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    logs.push(args.map((arg) => String(arg)).join(" "));
  };
  const roots: string[] = [];
  const apps: string[] = [];
  const ladder = (provider: string): string =>
    `    - { provider: ${provider}, name: "global.zai.glm-5.3" }`;
  function app(passwords: string): string {
    const dir = tempDir();
    apps.push(dir);
    const parsed = parse(
      readFileSync(join(trio, "template/app/trio.config.yaml"), "utf8").replace("__TRIO_VERSION__", "0.2.1"),
    ) as { secrets: { team_passwords: Record<string, string> } };
    if (passwords.trim() !== "") {
      const extra = parse(`team_passwords:\n${passwords}`) as { team_passwords: Record<string, string> };
      parsed.secrets.team_passwords = extra.team_passwords;
    }
    writeFileSync(join(dir, "trio.config.yaml"), stringify(parsed));
    return dir;
  }
  function team(dir: string, provider: string): void {
    const folder = join(dir, "config/teams/payments");
    mkdirSync(folder, { recursive: true });
    writeFileSync(
      join(folder, "team.yaml"),
      `team: payments\nextra_checks: []\ntools: []\ntargetRepos:\n  - name: payments\n    repo: example/payments\n    defaultBranch: main\nmodel_ladders:\n  chief_of_staff:\n${ladder(provider)}\n`,
    );
    writeFileSync(join(folder, "routines.yaml"), "team: payments\nroutines: []\n");
  }
  function rootWith(base: string): string {
    const dir = tempDir();
    roots.push(dir);
    mkdirSync(join(dir, "config"));
    symlinkSync(join(trio, "config/schema"), join(dir, "config/schema"));
    writeFileSync(join(dir, "config/base.yaml"), base);
    return dir;
  }
  try {
    const defaults = readFileSync(join(trio, "config/base.yaml"), "utf8").replace(
      "provider: bedrock",
      `provider: ${word}`,
    );
    logs.length = 0;
    assert.equal(configGate(rootWith(defaults), app("")), 1);
    const refused = logs.join("\n");
    assert.match(refused, /agents\.chief_of_staff\.model_ladder\[0\]\.provider is not a registered adapter/);
    assert.equal(refused.includes(word), false);

    logs.length = 0;
    const badTeam = app("    payments: secret://team-payments-password\n");
    team(badTeam, word);
    assert.equal(configGate(trio, badTeam), 1);
    const teamRefused = logs.join("\n");
    assert.match(teamRefused, /model_ladders\.chief_of_staff\[0\]\.provider is not a registered adapter/);
    assert.equal(teamRefused.includes(word), false);

    const registered = `${readFileSync(join(trio, "config/base.yaml"), "utf8")}
providers:
  local:
    adapter: openai-compatible
    base_url: http://127.0.0.1:9/v1
    api_key: env:TRIO_LOCAL_API_KEY
`;
    const goodTeam = app("    payments: secret://team-payments-password\n");
    team(goodTeam, "local");
    assert.equal(configGate(rootWith(registered), goodTeam), 0);
  } finally {
    console.error = original;
    for (const dir of [...apps, ...roots]) rmSync(dir, { recursive: true, force: true });
    delete process.env.TRIO_JSONSCHEMA_BIN;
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
