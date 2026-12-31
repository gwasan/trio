import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import type { ModelProvider } from "../../model-provider/src/index.ts";
import { runEngineer } from "../src/delivery.ts";
import { generateWorkspaceProducts } from "../src/generate-products.ts";
import { loadRepoPathOwnership, loadTargetRepos } from "../src/config.ts";
import { generateProductRepo } from "../src/generate-products.ts";
import {
  detectPathOverlap,
  globMatches,
  overlapProblems,
  pathOwnershipProblems,
  pathOwnershipPrompt,
  preparePathOwnership,
} from "../src/path-ownership.ts";
import { attachProductGate } from "../src/product-gate.ts";
import "./fixture-browser-checkers.ts";

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "user.name=seed", "-c", "user.email=seed@localhost", ...args], { cwd, encoding: "utf8" }).trim();

const write = (root: string, rel: string, text: string): void => {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};

function setupTeamConfig(workspaceRoot: string): void {
  write(
    workspaceRoot,
    "config/teams/team-a/team.yaml",
    [
      "targetRepos:",
      "  - name: platform-app",
      "    repo: example/platform-app",
      "    defaultBranch: main",
      "    ownedPaths:",
      '      - "apps/web/app/billing/**"',
      '      - "apps/api/src/billing/**"',
      "    sharedPaths:",
      '      - path: "packages/api-contract/**"',
      "        owner: contracts-owner",
      "",
    ].join("\n"),
  );
  write(
    workspaceRoot,
    "config/teams/team-b/team.yaml",
    [
      "targetRepos:",
      "  - name: platform-app",
      "    repo: example/platform-app",
      "    defaultBranch: main",
      "    ownedPaths:",
      '      - "apps/web/app/support/**"',
      '      - "apps/api/src/support/**"',
      "    sharedPaths:",
      '      - path: "packages/api-contract/**"',
      "        owner: contracts-owner",
      "",
    ].join("\n"),
  );
  write(
    workspaceRoot,
    "config/teams/contracts-owner/team.yaml",
    [
      "targetRepos:",
      "  - name: platform-app",
      "    repo: example/platform-app",
      "    defaultBranch: main",
      "    ownedPaths:",
      '      - "packages/api-contract/**"',
      "    sharedPaths:",
      '      - path: "packages/api-contract/**"',
      "        owner: contracts-owner",
      "",
    ].join("\n"),
  );
}

test("#282 team.yaml declares ownedPaths and sharedPaths and generates read-only prompt context for other teams", () => {
  const root = mkdtempSync(join(tmpdir(), "trio-282-config-"));
  try {
    setupTeamConfig(root);
    const reposA = loadTargetRepos(root, "team-a");
    assert.deepEqual(reposA[0]?.ownedPaths, ["apps/web/app/billing/**", "apps/api/src/billing/**"]);
    assert.deepEqual(reposA[0]?.sharedPaths, [{ path: "packages/api-contract/**", owner: "contracts-owner" }]);

    const ownershipA = loadRepoPathOwnership(root, "team-a", "example/platform-app");
    assert.equal(ownershipA.team, "team-a");
    assert.equal(ownershipA.teamOwners.length, 3);
    assert.equal(ownershipA.sharedPaths.length, 1);

    const promptA = pathOwnershipPrompt(ownershipA);
    assert.equal(promptA.includes("Owned paths (writable): apps/web/app/billing/**, apps/api/src/billing/**"), true, promptA);
    assert.equal(promptA.includes("read-only context"), true, promptA);
    assert.equal(promptA.includes("Shared path packages/api-contract/** is read-only for team-a (owned by contracts-owner)"), true, promptA);
    assert.equal(promptA.includes("Team team-b owns apps/web/app/support/**"), true, promptA);

    const ownershipContracts = loadRepoPathOwnership(root, "contracts-owner", "example/platform-app");
    const promptContracts = pathOwnershipPrompt(ownershipContracts);
    assert.equal(promptContracts.includes("Shared path packages/api-contract/** is owned by your team (contracts-owner)"), true, promptContracts);

    assert.equal(globMatches("apps/web/app/billing/**", "apps/web/app/billing/page.tsx"), true);
    assert.equal(globMatches("apps/web/app/billing/**", "apps/web/app/support/page.tsx"), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("#282 gate rejects edits outside ownedPaths, enforces shared contract ownership, and allows owning team", () => {
  const root = mkdtempSync(join(tmpdir(), "trio-282-gate-"));
  try {
    setupTeamConfig(root);
    const repo = join(root, "repo");
    mkdirSync(repo, { recursive: true });
    write(repo, "package.json", JSON.stringify({ name: "platform-app", scripts: { test: "node --test tests/health.test.js", start: "node server.js" } }) + "\n");
    write(
      repo,
      "server.js",
      'const { createServer } = require("node:http");\nfunction start() { createServer((req, res) => { res.writeHead(200); res.end("ok"); }).listen(Number(process.env.PORT || 3000), "0.0.0.0"); }\nif (require.main === module) start();\nmodule.exports = { start };\n',
    );
    write(repo, "tests/health.test.js", 'const { test } = require("node:test");\nconst assert = require("node:assert/strict");\ntest("ok", () => assert.equal(1, 1));\n');
    write(repo, "Dockerfile", 'FROM node:22-alpine\nUSER node\nHEALTHCHECK CMD true\nCMD ["node", "server.js"]\n');
    write(repo, "apps/web/app/billing/page.tsx", "export const billing = 1;\n");
    write(repo, "apps/web/app/support/page.tsx", "export const support = 1;\n");
    write(repo, "packages/api-contract/src/index.ts", "export const version = 1;\n");
    attachProductGate(repo, "node");
    git(repo, "init", "-q", "-b", "main");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "seed");

    git(repo, "checkout", "-q", "-b", "trio/team-a/out-of-bounds");
    preparePathOwnership(repo, loadRepoPathOwnership(root, "team-a", "example/platform-app"));
    write(repo, "apps/web/app/support/page.tsx", "export const support = 2;\n");
    const badTeamEdit = spawnSync(process.execPath, ["scripts/trio-product-gate.mjs"], { cwd: repo, encoding: "utf8", timeout: 60_000 });
    assert.notEqual(badTeamEdit.status, 0);
    const badOut = String(badTeamEdit.stdout) + String(badTeamEdit.stderr);
    assert.equal(badOut.includes("apps/web/app/support/page.tsx is outside team team-a's owned paths (owned by team-b)"), true, badOut);
    assert.match(badOut, /Submit a cross-team request to team-b/);

    git(repo, "checkout", "-q", "--", "apps/web/app/support/page.tsx");
    write(repo, "packages/api-contract/src/index.ts", "export const version = 2;\n");
    const badShared = pathOwnershipProblems(repo);
    assert.equal(badShared.some((line) => line.includes("packages/api-contract/src/index.ts") && line.includes("contracts-owner") && line.includes("cross-team request")), true, badShared.join("\n"));

    preparePathOwnership(repo, loadRepoPathOwnership(root, "contracts-owner", "example/platform-app"));
    git(repo, "checkout", "-q", "-b", "trio/contracts-owner/shared-contract");
    assert.deepEqual(pathOwnershipProblems(repo), []);
    assert.deepEqual(pathOwnershipProblems(repo, undefined, "contracts-owner"), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("#282 detects path overlap before work starts and allows disjoint parallel deliveries to merge cleanly", () => {
  const disjoint = [
    { team: "team-a", repo: "example/platform-app", paths: ["apps/web/app/billing/**", "apps/api/src/billing/**"] },
    { team: "team-b", repo: "example/platform-app", paths: ["apps/web/app/support/**", "apps/api/src/support/**"] },
  ];
  assert.deepEqual(detectPathOverlap(disjoint), []);
  assert.deepEqual(overlapProblems(disjoint), []);

  const overlapping = [
    { team: "team-a", repo: "example/platform-app", paths: ["apps/web/app/**"] },
    { team: "team-b", repo: "example/platform-app", paths: ["apps/web/app/support/**"] },
  ];
  const problems = overlapProblems(overlapping);
  assert.equal(problems.length, 1);
  assert.equal((problems[0] ?? "").includes("overlapping path ownership in example/platform-app between team-a"), true, problems[0]);

  const root = mkdtempSync(join(tmpdir(), "trio-282-parallel-"));
  try {
    setupTeamConfig(root);
    const bare = join(root, "origin.git");
    git(root, "init", "-q", "--bare", "-b", "main", bare);
    const seed = join(root, "seed");
    generateProductRepo(root, { name: "web", repo: "example/platform-app", defaultBranch: "main", role: "frontend", stack: "nextjs", path: "seed", contexts: ["billing", "support"] });
    assert.equal(existsSync(join(seed, "apps/web/app/billing/page.tsx")), true);
    assert.equal(existsSync(join(seed, "apps/web/app/support/page.tsx")), true);
    git(seed, "init", "-q", "-b", "main");
    git(seed, "add", "-A");
    git(seed, "commit", "-q", "-m", "seed");
    git(seed, "remote", "add", "origin", bare);
    git(seed, "push", "-q", "origin", "main");

    const workA = join(root, "work-a");
    const workB = join(root, "work-b");
    execFileSync("git", ["clone", "-q", bare, workA]);
    execFileSync("git", ["clone", "-q", bare, workB]);

    git(workA, "checkout", "-q", "-b", "trio/team-a/billing");
    preparePathOwnership(workA, loadRepoPathOwnership(root, "team-a", "example/platform-app"));
    write(workA, "apps/web/app/billing/page.tsx", "export default function Billing() { return <h1>Billing v2</h1>; }\n");
    assert.deepEqual(pathOwnershipProblems(workA), []);
    git(workA, "add", "apps/web/app/billing/page.tsx");
    git(workA, "commit", "-q", "-m", "team-a billing update");

    git(workB, "checkout", "-q", "-b", "trio/team-b/support");
    preparePathOwnership(workB, loadRepoPathOwnership(root, "team-b", "example/platform-app"));
    write(workB, "apps/web/app/support/page.tsx", "export default function Support() { return <h1>Support v2</h1>; }\n");
    assert.deepEqual(pathOwnershipProblems(workB), []);
    git(workB, "add", "apps/web/app/support/page.tsx");
    git(workB, "commit", "-q", "-m", "team-b support update");

    git(workA, "push", "-q", "origin", "HEAD:main");
    git(workB, "fetch", "-q", "origin", "main");
    git(workB, "merge", "-q", "--no-edit", "origin/main");
    git(workB, "push", "-q", "origin", "HEAD:main");

    const finalCheck = join(root, "final");
    execFileSync("git", ["clone", "-q", bare, finalCheck]);
    assert.match(readFileSync(join(finalCheck, "apps/web/app/billing/page.tsx"), "utf8"), /Billing v2/);
    assert.match(readFileSync(join(finalCheck, "apps/web/app/support/page.tsx"), "utf8"), /Support v2/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("#282 delivery tells the builder its owned paths, supplies read-only context, and stops overlapping work before the builder starts", async () => {
  const root = mkdtempSync(join(tmpdir(), "trio-282-delivery-"));
  const saved = { ...process.env };
  try {
    process.env.TRIO_BUILDER_DRIVER = "tool-loop";
    delete process.env.TRIO_DELIVERY_MODE;
    setupTeamConfig(root);
    for (const team of ["team-a", "team-b", "contracts-owner"]) {
      const file = join(root, "config/teams", team, "team.yaml");
      writeFileSync(file, readFileSync(file, "utf8").replace("    defaultBranch: main", "    defaultBranch: main\n    path: products/platform-app"));
    }
    const repo = join(root, "products/platform-app");
    write(repo, "package.json", JSON.stringify({ name: "platform-app", scripts: { test: "node --test tests/health.test.js", start: "node server.js" } }) + "\n");
    write(repo, "server.js", "module.exports = {};\n");
    write(repo, "apps/web/app/billing/page.tsx", "export const billing = 1;\n");
    write(repo, "apps/web/app/support/page.tsx", "export const supportMarker = 2;\n");
    write(repo, "packages/api-contract/src/index.ts", "export const sharedContractMarker = 3;\n");
    attachProductGate(repo, "node");
    git(repo, "init", "-q", "-b", "main");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "seed");

    const prompts: string[] = [];
    const provider: ModelProvider = {
      id: "bedrock",
      modelId: "stub-tools",
      complete: async () => "",
      converseTools: async (...args: unknown[]) => {
        prompts.push(JSON.stringify(args));
        if (prompts.length === 1) {
          return { text: "", stopReason: "tool_use", toolCalls: [{ id: "a", name: "write_file", input: { path: "apps/web/app/support/page.tsx", content: "export const supportMarker = 4;\n" } }] };
        }
        return { text: "done", toolCalls: [], stopReason: "end_turn" };
      },
    };
    const result = await runEngineer({
      team: "team-a",
      title: "Update billing",
      repos: loadTargetRepos(root, "team-a"),
      teamDir: join(root, "data/teams/team-a"),
      configRoot: root,
      provider,
    });
    assert.ok(prompts.length > 0, JSON.stringify(result));
    assert.match(prompts[0]!, /Owned paths \(writable\): apps\/web\/app\/billing/);
    assert.match(prompts[0]!, /Read-only file packages\/api-contract\/src\/index.ts/);
    assert.match(prompts[0]!, /sharedContractMarker/);
    assert.match(prompts[0]!, /Team team-b owns apps\/web\/app\/support/);
    assert.ok(result.checks.some((check) => !check.ok), JSON.stringify(result));
    assert.match(result.checks.map((check) => check.detail).join("\n"), /apps\/web\/app\/support\/page.tsx is outside team team-a's owned paths \(owned by team-b\)/);

    const teamB = join(root, "config/teams/team-b/team.yaml");
    writeFileSync(teamB, readFileSync(teamB, "utf8").replace("apps/web/app/support/**", "apps/web/app/**"));
    const before = prompts.length;
    const blocked = await runEngineer({
      team: "team-a",
      title: "Update billing again",
      repos: loadTargetRepos(root, "team-a"),
      teamDir: join(root, "data/teams/team-a"),
      configRoot: root,
      provider,
    });
    assert.equal(prompts.length, before);
    assert.match(blocked.checks.map((check) => check.detail).join("\n"), /Fix: overlapping path ownership/);
  } finally {
    process.env = saved;
    rmSync(root, { recursive: true, force: true });
  }
});

test("#282 workspace starters generate configured context folders and ownership checks include committed and uncommitted changes", () => {
  const root = mkdtempSync(join(tmpdir(), "trio-282-workspace-"));
  try {
    write(root, "trio.config.yaml", JSON.stringify({
      products: [{ name: "web", repo: "example/platform-app", defaultBranch: "main", role: "frontend", stack: "nextjs", path: "products/web", contexts: ["billing", "support"] }],
    }));
    generateWorkspaceProducts(root);
    const repo = join(root, "products/web");
    assert.equal(existsSync(join(repo, "apps/web/app/billing/page.tsx")), true);
    assert.equal(existsSync(join(repo, "apps/web/app/support/page.tsx")), true);
    git(repo, "init", "-q", "-b", "main");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "seed");
    setupTeamConfig(root);
    git(repo, "checkout", "-q", "-b", "trio/team-a/change");
    preparePathOwnership(repo, loadRepoPathOwnership(root, "team-a", "example/platform-app"));
    write(repo, "apps/web/app/support/page.tsx", "export const changed = true;\n");
    git(repo, "add", "apps/web/app/support/page.tsx");
    git(repo, "commit", "-q", "-m", "outside change");
    write(repo, "apps/web/app/billing/page.tsx", "export const changed = true;\n");
    const problems = pathOwnershipProblems(repo);
    assert.equal(problems.length, 1, problems.join("\n"));
    assert.match(problems[0]!, /apps\/web\/app\/support\/page.tsx.*team-b/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
