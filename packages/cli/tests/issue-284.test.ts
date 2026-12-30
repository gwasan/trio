import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { parse, stringify } from "yaml";

import { pathOwnershipProblems, preparePathOwnership } from "../../../platform/workspace/src/path-ownership.ts";
import { loadRepoPathOwnership } from "../../../platform/workspace/src/config.ts";
import { teamSchema } from "../../../platform/workspace/src/team-schema.ts";
import { addTeam } from "../src/add-team.ts";
import { check } from "../src/check.ts";
import { createApp } from "../src/new-app.ts";
import { trioRootFrom } from "../src/version.ts";

const trio = trioRootFrom(import.meta.url);

function write(root: string, rel: string, text: string): void {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function teamYaml(team: string, context: string, sharedOwner: string): string {
  return [
    "team: " + team,
    "extra_checks: []",
    "tools: []",
    "targetRepos:",
    "  - name: web",
    "    repo: example/web",
    "    defaultBranch: main",
    "    ownedPaths:",
    '      - "apps/web/app/' + context + '/**"',
    "    sharedPaths:",
    '      - path: "packages/shared/**"',
    "        owner: " + sharedOwner,
    "    contexts:",
    "      - " + context,
    "",
  ].join("\n");
}

test("published team schema matches the canonical team config definition", () => {
  const published = JSON.parse(readFileSync(join(trio, "config/schema/team.schema.json"), "utf8")) as unknown;
  assert.deepEqual(published, teamSchema);
});

test("a generated path-ownership workspace passes pnpm gate", () => {
  const dir = mkdtempSync(join(tmpdir(), "trio-284-gate-"));
  try {
    assert.equal(createApp(dir), 0);
    assert.equal(addTeam("team-a", dir), 0);
    assert.equal(addTeam("team-b", dir), 0);
    assert.equal(addTeam("team-c", dir), 0);
    write(dir, "config/teams/team-a/team.yaml", teamYaml("team-a", "billing", "team-c"));
    write(dir, "config/teams/team-b/team.yaml", teamYaml("team-b", "support", "team-c"));
    write(dir, "config/teams/team-c/team.yaml", teamYaml("team-c", "shared", "team-c"));
    write(dir, "config/teams/team-a/charter.md", "# Team A\n");
    const configPath = join(dir, "trio.config.yaml");
    const config = parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
    config.defaultOwner = "team-c";
    writeFileSync(configPath, stringify(config));
    mkdirSync(join(dir, "node_modules/@types"), { recursive: true });
    symlinkSync(trio, join(dir, "node_modules/trio"), "dir");
    mkdirSync(join(dir, "node_modules/.bin"), { recursive: true });
    symlinkSync(join(trio, "packages/cli/bin/trio.js"), join(dir, "node_modules/.bin/trio"));
    symlinkSync(join(trio, "node_modules/@types/node"), join(dir, "node_modules/@types/node"), "dir");
    const schema = join(trio, ".venv/bin/check-jsonschema");
    if (existsSync(schema)) process.env.TRIO_JSONSCHEMA_BIN = schema;
        const ran = spawnSync("pnpm", ["gate"], {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, PATH: join(dir, "node_modules/.bin") + ":" + (process.env.PATH ?? "") },
    });
    assert.equal(ran.status, 0, (ran.stdout ?? "") + (ran.stderr ?? ""));
    assert.equal(check(dir), 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    delete process.env.TRIO_JSONSCHEMA_BIN;
  }
});

test("the team schema rejects an invalid key", () => {
  const dir = mkdtempSync(join(tmpdir(), "trio-284-invalid-"));
  try {
    assert.equal(createApp(dir), 0);
    assert.equal(addTeam("team-a", dir), 0);
    write(
      dir,
      "config/teams/team-a/team.yaml",
      teamYaml("team-a", "billing", "team-a") + "unexpected: true\n",
    );
    mkdirSync(join(dir, "node_modules/@types"), { recursive: true });
    symlinkSync(trio, join(dir, "node_modules/trio"), "dir");
    mkdirSync(join(dir, "node_modules/.bin"), { recursive: true });
    symlinkSync(join(trio, "packages/cli/bin/trio.js"), join(dir, "node_modules/.bin/trio"));
    symlinkSync(join(trio, "node_modules/@types/node"), join(dir, "node_modules/@types/node"), "dir");
    const schema = join(trio, ".venv/bin/check-jsonschema");
    if (existsSync(schema)) process.env.TRIO_JSONSCHEMA_BIN = schema;
    assert.notEqual(check(dir), 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    delete process.env.TRIO_JSONSCHEMA_BIN;
  }
});

function ownershipRepo(withDefault: boolean): { workspace: string; repo: string } {
  const workspace = mkdtempSync(join(tmpdir(), "trio-284-own-"));
  const repo = join(workspace, "product");
  mkdirSync(repo, { recursive: true });
  write(workspace, "config/teams/team-a/team.yaml", teamYaml("team-a", "billing", "team-c"));
  write(workspace, "config/teams/team-b/team.yaml", teamYaml("team-b", "support", "team-c"));
  write(
    workspace,
    "trio.config.yaml",
    ["teams:", "  - team-a", "  - team-b", "  - team-c", ...(withDefault ? ["defaultOwner: team-c"] : []), ""].join("\n"),
  );
  spawnSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  write(repo, "README.md", "seed\n");
  spawnSync("git", ["-c", "user.name=seed", "-c", "user.email=seed@localhost", "add", "."], { cwd: repo });
  spawnSync("git", ["-c", "user.name=seed", "-c", "user.email=seed@localhost", "commit", "-qm", "seed"], { cwd: repo });
  preparePathOwnership(repo, loadRepoPathOwnership(workspace, "team-a", "example/web"));
  spawnSync("git", ["-c", "user.name=seed", "-c", "user.email=seed@localhost", "add", "."], { cwd: repo });
  spawnSync("git", ["-c", "user.name=seed", "-c", "user.email=seed@localhost", "commit", "-qm", "ownership"], { cwd: repo });
  spawnSync("git", ["checkout", "-q", "-b", "trio/team-a/change"], { cwd: repo });
  write(repo, "docs/new-note.md", "new\n");
  return { workspace, repo };
}

test("an uncovered path without defaultOwner fails closed", () => {
  const { workspace, repo } = ownershipRepo(false);
  try {
    const problems = pathOwnershipProblems(repo);
    assert.equal(problems.length, 1, problems.join("\n"));
    assert.match(problems[0] ?? "", /docs\/new-note\.md is not covered by any path ownership pattern and defaultOwner is not set/);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("an uncovered path with defaultOwner is assigned to that owner", () => {
  const { workspace, repo } = ownershipRepo(true);
  try {
    const committed = JSON.parse(readFileSync(join(repo, ".trio/path-ownership.json"), "utf8")) as { defaultOwner?: string };
    assert.equal(committed.defaultOwner, "team-c");
    const denied = pathOwnershipProblems(repo, undefined, "team-a");
    assert.equal(denied.length, 1, denied.join("\n"));
    assert.match(denied[0] ?? "", /belongs to defaultOwner team-c/);
    spawnSync("git", ["checkout", "-q", "-b", "trio/team-c/change"], { cwd: repo });
    const allowed = pathOwnershipProblems(repo, undefined, "team-c");
    assert.deepEqual(allowed, []);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});
