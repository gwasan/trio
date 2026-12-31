import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";

import { parse, stringify } from "yaml";

import { allowedSyncPath, isStale } from "../src/pstack.ts";
import { repoRoot } from "../src/repo-root.ts";
import { sharedMonorepoProblems } from "../src/shared-monorepo.ts";

const trio = repoRoot(import.meta.url);
const fixture = mkdtempSync(join(tmpdir(), "trio-operating-"));
const tracked = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: trio, encoding: "utf8" })
  .split("\0")
  .filter(Boolean);

for (const file of new Set(tracked)) {
  const source = join(trio, file);
  if (!existsSync(source) || !lstatSync(source).isFile()) continue;
  mkdirSync(dirname(join(fixture, file)), { recursive: true });
  cpSync(source, join(fixture, file));
}
symlinkSync(join(trio, "node_modules"), join(fixture, "node_modules"), "dir");

after(() => rmSync(fixture, { recursive: true, force: true }));

function run(script: string): { status: number | null; output: string } {
  const args = ["--experimental-strip-types", join(fixture, "platform/gate/src", script)];
  if (script === "check-pinning.ts") args.push(fixture);
  const result = spawnSync(process.execPath, args, { cwd: fixture, encoding: "utf8" });
  return { status: result.status, output: result.stdout + result.stderr };
}

function changed(file: string, mutate: (path: string) => void, body: () => void): void {
  const path = join(fixture, file);
  const original = existsSync(path) ? readFileSync(path) : undefined;
  try {
    mkdirSync(dirname(path), { recursive: true });
    mutate(path);
    body();
  } finally {
    if (original === undefined) rmSync(path, { force: true });
    else writeFileSync(path, original);
  }
}

function fails(script: string, expected: RegExp): void {
  const result = run(script);
  console.log(result.output.trim());
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, expected);
}

const operating = "check-operating-method.ts";
const pinning = "check-pinning.ts";

test("the current repository and its copy pass operating-method and pinning checks", () => {
  for (const script of [operating, pinning]) {
    const result = run(script);
    assert.equal(result.status, 0, result.output);
    const direct = spawnSync(process.execPath, ["--experimental-strip-types", join(trio, "platform/gate/src", script)], {
      cwd: trio,
      encoding: "utf8",
    });
    assert.equal(direct.status, 0, direct.stdout + direct.stderr);
  }
});

test("edited, removed and unrecorded vendored skills fail", () => {
  changed(".opencode/skills/correct/SKILL.md", (path) => appendFileSync(path, "\nLocal edit\n"), () => {
    fails(operating, /\.opencode\/skills\/correct\/SKILL\.md differs from upstream/);
  });
  changed(".opencode/skills/correct/SKILL.md", (path) => rmSync(path), () => {
    fails(operating, /\.opencode\/skills\/correct\/SKILL\.md is missing/);
  });
  changed(".opencode/skills/local/SKILL.md", (path) => writeFileSync(path, "Local skill\n"), () => {
    fails(operating, /\.opencode\/skills\/local\/SKILL\.md is not recorded/);
  });
  changed(".opencode/pstack.lock.json", (path) => rmSync(path), () => {
    fails(operating, /pstack\.lock\.json is missing/);
  });
});

test("a missing or non-monthly sync workflow fails", () => {
  const file = ".github/workflows/pstack-sync.yml";
  changed(file, (path) => rmSync(path), () => fails(operating, /pstack-sync\.yml must exist/));
  changed(
    file,
    (path) => {
      const doc = parse(readFileSync(path, "utf8")) as { on: { schedule: { cron: string }[] } };
      doc.on.schedule = [{ cron: "17 16 * * 1" }];
      writeFileSync(path, stringify(doc));
    },
    () => fails(operating, /first day of every month/),
  );
});

test("a decision record missing any required section fails", () => {
  for (const section of ["Date", "Decision", "Reason", "Sources"]) {
    changed(
      "docs/decisions/0001-operating-method.md",
      (path) => writeFileSync(path, readFileSync(path, "utf8").replace("## " + section + "\n", "## Removed\n")),
      () => fails(operating, new RegExp("0001-operating-method\\.md needs a non-empty ## " + section + " section")),
    );
  }
});

test("dependency ranges in the root, templates and new packages fail", () => {
  for (const file of ["package.json", "template/app/package.json", "packages/example/package.json"]) {
    changed(
      file,
      (path) => {
        const pkg = existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>) : { name: "example" };
        pkg.dependencies = { ...(pkg.dependencies as Record<string, string> | undefined), example: "^1.2.3" };
        writeFileSync(path, JSON.stringify(pkg));
      },
      () => fails(pinning, /example is "\^1\.2\.3"\. Use an exact version/),
    );
  }
});

test("an unpinned GitHub Action fails", () => {
  changed(
    ".github/workflows/unpinned.yml",
    (path) => writeFileSync(path, "name: example\non: push\njobs:\n  example:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n"),
    () => fails(pinning, /actions\/checkout@v4\. Pin GitHub Actions/),
  );
});

test("a Docker image without a digest fails", () => {
  changed("Dockerfile.example", (path) => writeFileSync(path, "FROM node:22-alpine\n"), () => {
    fails(pinning, /FROM node:22-alpine must pin the image by @sha256 digest/);
  });
});

test("missing lockfiles, unfrozen installs and missing exact-save settings fail", () => {
  changed("pnpm-lock.yaml", (path) => rmSync(path), () => fails(pinning, /commit pnpm-lock\.yaml/));
  changed(".npmrc", (path) => writeFileSync(path, readFileSync(path, "utf8").replace("save-exact=true", "save-exact=false")), () => {
    fails(pinning, /\.npmrc must set save-exact=true/);
  });
  changed(
    ".github/workflows/unfrozen.yml",
    (path) => writeFileSync(path, "name: example\non: push\njobs:\n  example:\n    runs-on: ubuntu-latest\n    steps:\n      - run: pnpm install\n"),
    () => fails(pinning, /pnpm install --frozen-lockfile/),
  );
});

test("sync automation can change only vendored skills and detects stale pins after 35 days", () => {
  assert.equal(allowedSyncPath(".opencode/skills/correct/SKILL.md"), true);
  assert.equal(allowedSyncPath(".opencode/pstack.lock.json"), true);
  for (const path of [".github/workflows/gate.yml", ".opencode/pstack-ATTRIBUTION.md", ".opencode/skills-other/file", ".opencode/skills/../escape"]) {
    assert.equal(allowedSyncPath(path), false, path);
  }
  const now = Date.parse("2026-12-31T00:00:00Z");
  assert.equal(isStale("2026-11-26T00:00:00Z", now, false), false);
  assert.equal(isStale("2026-11-25T23:59:59Z", now, false), true);
  assert.equal(isStale("2026-11-01T00:00:00Z", now, true), false);
  assert.equal(isStale(undefined, now, false), false);
});

test("shared monorepo restriction is optional and rejects teams targeting other repositories", () => {
  const root = mkdtempSync(join(tmpdir(), "trio-monorepo-"));
  const put = (file: string, value: unknown): void => {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), stringify(value));
  };
  try {
    put("trio.config.yaml", { teams: ["alpha", "beta"] });
    put("config/teams/alpha/team.yaml", { targetRepos: [{ repo: "example/shared" }] });
    put("config/teams/beta/team.yaml", { targetRepos: [{ repo: "example/other" }] });
    assert.deepEqual(sharedMonorepoProblems(root), []);
    put("trio.config.yaml", { teams: ["alpha", "beta"], sharedMonorepo: false });
    assert.deepEqual(sharedMonorepoProblems(root), []);
    put("trio.config.yaml", { teams: ["alpha", "beta"], sharedMonorepo: true });
    assert.match(sharedMonorepoProblems(root).join("\n"), /config\/teams\/beta\/team\.yaml targets example\/other/);
    put("config/teams/beta/team.yaml", { targetRepos: [{ repo: "example/shared" }] });
    assert.deepEqual(sharedMonorepoProblems(root), []);
    put("trio.config.yaml", { teams: ["alpha", "beta"], sharedMonorepo: "example/required" });
    assert.equal(sharedMonorepoProblems(root).length, 2);
    put("trio.config.yaml", { teams: ["alpha", "beta"], sharedMonorepo: "example/shared" });
    put("config/teams/beta/team.yaml", { targetRepos: [{ repo: "example/shared" }, { repo: "example/other" }] });
    assert.match(sharedMonorepoProblems(root).join("\n"), /exactly one targetRepos/);
    put("trio.config.yaml", { teams: ["alpha"], sharedMonorepo: 3 });
    assert.match(sharedMonorepoProblems(root).join("\n"), /sharedMonorepo must be/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the repository passes again after deliberate violations are removed", () => {
  for (const script of [operating, pinning]) {
    const result = run(script);
    assert.equal(result.status, 0, result.output);
  }
});
