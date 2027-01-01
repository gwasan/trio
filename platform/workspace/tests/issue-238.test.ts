import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { start } from "../../portal/src/server.ts";
import { openTeamStore } from "../../team-store/src/index.ts";
import { resolveStackAdapter } from "../src/adapters/index.ts";
import { CRASH_RECOVERY_MESSAGE, recoverInterruptedBuilds } from "../src/crash-recovery.ts";
import { ensureNodeModulesIgnored, scaffoldManifestProblems } from "../src/generate.ts";
import { generateProductRepo } from "../src/generate-products.ts";
import "./fixture-browser-checkers.ts";
import {
  attachProductGate,
  committedBuildArtefactProblems,
  generatedTestProblems,
  productGateIntegrityProblems,
  productGateScript,
  sourceGrepOnlyTest,
} from "../src/product-gate.ts";

function git(cwd: string, args: readonly string[]): string {
  const ran = spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@localhost", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@localhost" },
  });
  assert.equal(ran.status, 0, `git ${args.join(" ")}: ${ran.stderr}`);
  return String(ran.stdout).trim();
}

function initRepo(dir: string): void {
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "scaffold"]);
}

function scaffold(stack: "nextjs" | "nestjs"): string {
  const dir = mkdtempSync(join(tmpdir(), `trio-238-${stack}-`));
  generateProductRepo(dir, { name: "lookup", repo: "example/lookup", defaultBranch: "main", role: stack === "nextjs" ? "frontend" : "backend", stack, path: "." });
  initRepo(dir);
  return join(dir, ".");
}

function runGate(dir: string): { ok: boolean; out: string } {
  const ran = spawnSync(process.execPath, ["scripts/trio-product-gate.mjs"], {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, NODE_ENV: undefined },
    timeout: 110_000,
  });
  return { ok: ran.status === 0, out: `${ran.stdout ?? ""}${ran.stderr ?? ""}` };
}

const grepOnlyTest = `const assert = require("node:assert/strict");
const { test } = require("node:test");
const { readFileSync } = require("node:fs");
test("lookup page calls the api", () => {
  const page = readFileSync("app/lookup/page.tsx", "utf8");
  assert.equal(page.includes("fetch("), true);
});
`;

test("builder manifest cannot write the Trio gate script or workflow", () => {
  const dir = scaffold("nextjs");
  try {
    for (const path of ["scripts/trio-product-gate.mjs", ".github/workflows/trio-product-gate.yml"]) {
      const problems = scaffoldManifestProblems(dir, [{ path, content: "tampered\n" }]);
      assert.equal(problems.some((line) => line.startsWith(`Fix: refused to write ${path}`)), true, path);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a task change that alters or deletes the gate script or workflow is rejected, while a Trio gate refresh passes", () => {
  const dir = scaffold("nextjs");
  try {
    assert.deepEqual(productGateIntegrityProblems(dir), []);
    const gatePath = join(dir, "scripts/trio-product-gate.mjs");
    const original = readFileSync(gatePath, "utf8");
    writeFileSync(gatePath, original.replace("const SECRET", "const SKIP = true;\nconst SECRET"));
    assert.equal(productGateIntegrityProblems(dir).some((line) => line.includes("Fix: restore scripts/trio-product-gate.mjs")), true);
    const tampered = runGate(dir);
    assert.equal(tampered.ok, false);
    assert.match(tampered.out, /Fix: restore scripts\/trio-product-gate\.mjs/);
    git(dir, ["checkout", "-q", "--", "scripts/trio-product-gate.mjs"]);

    rmSync(gatePath);
    assert.equal(productGateIntegrityProblems(dir).some((line) => line.includes("Fix: restore scripts/trio-product-gate.mjs")), true);
    git(dir, ["checkout", "-q", "--", "scripts/trio-product-gate.mjs"]);

    const workflow = join(dir, ".github/workflows/trio-product-gate.yml");
    writeFileSync(workflow, "name: gate\non: push\njobs: {}\n");
    assert.equal(productGateIntegrityProblems(dir).some((line) => line.includes("Fix: restore .github/workflows/trio-product-gate.yml")), true);
    git(dir, ["checkout", "-q", "--", ".github/workflows/trio-product-gate.yml"]);

    mkdirSync(join(dir, ".github/workflows"), { recursive: true });
    writeFileSync(join(dir, ".github/workflows/gate.yml"), readFileSync(workflow, "utf8"));
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", "add gate.yml"]);
    writeFileSync(join(dir, ".github/workflows/gate.yml"), "name: gate\non: push\njobs: {}\n");
    assert.equal(productGateIntegrityProblems(dir).some((line) => line.includes("Fix: restore .github/workflows/gate.yml")), true);
    git(dir, ["checkout", "-q", "--", ".github/workflows/gate.yml"]);

    writeFileSync(gatePath, original.replace(/const TRIO_GATE_SHA256 = "[0-9a-f]*";/, 'const TRIO_GATE_SHA256 = "";'));
    git(dir, ["commit", "-q", "-am", "older gate"]);
    attachProductGate(dir, "nextjs");
    assert.equal(readFileSync(gatePath, "utf8"), productGateScript("nextjs"));
    assert.deepEqual(productGateIntegrityProblems(dir), []);
    git(dir, ["checkout", "-q", "-b", "trio/team-a/refresh"]);
    git(dir, ["commit", "-q", "-am", "trio refresh"]);
    assert.deepEqual(productGateIntegrityProblems(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("generated .gitignore ignores build artefacts and tracked tsbuildinfo or .next files are rejected", () => {
  for (const stack of ["nextjs", "nestjs"] as const) {
    const files = resolveStackAdapter(stack).scaffold({ name: "lookup", role: stack === "nextjs" ? "frontend" : "backend" });
    const ignore = files.find((file) => file.path === ".gitignore");
    assert.ok(ignore !== undefined);
    assert.match(ignore.content, /^\*\.tsbuildinfo$/m);
    assert.match(ignore.content, /^\.next\/$/m);
  }
  const dir = scaffold("nextjs");
  try {
    writeFileSync(join(dir, ".gitignore"), "node_modules/\n");
    ensureNodeModulesIgnored(dir);
    const ignore = readFileSync(join(dir, ".gitignore"), "utf8");
    assert.match(ignore, /^\*\.tsbuildinfo$/m);
    assert.match(ignore, /^\.next\/$/m);
    ensureNodeModulesIgnored(dir);
    assert.equal(readFileSync(join(dir, ".gitignore"), "utf8"), ignore);

    assert.deepEqual(committedBuildArtefactProblems(dir), []);
    writeFileSync(join(dir, "tsconfig.tsbuildinfo"), "{}");
    mkdirSync(join(dir, ".next"), { recursive: true });
    writeFileSync(join(dir, ".next/build-manifest.json"), "{}");
    git(dir, ["add", "-f", "tsconfig.tsbuildinfo", ".next/build-manifest.json"]);
    const problems = committedBuildArtefactProblems(dir);
    assert.equal(problems.some((line) => line.includes("Fix: tsconfig.tsbuildinfo is a committed build artefact")), true);
    assert.equal(problems.some((line) => line.includes("Fix: .next/build-manifest.json is a committed build artefact")), true);
    const gate = runGate(dir);
    assert.equal(gate.ok, false);
    assert.match(gate.out, /is a committed build artefact/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("new or changed grep-only tests are rejected while runtime tests and unchanged scaffold tests pass", () => {
  const dir = scaffold("nextjs");
  try {
    assert.equal(sourceGrepOnlyTest(readFileSync(join(dir, "apps/lookup/tests/home.test.js"), "utf8")), false);
    assert.deepEqual(generatedTestProblems(dir), []);
    const clean = runGate(dir);
    assert.doesNotMatch(clean.out, /only reads source files/);

    git(dir, ["checkout", "-q", "-b", "trio/team-a/task"]);
    mkdirSync(join(dir, "app/lookup"), { recursive: true });
    writeFileSync(join(dir, "app/lookup/page.tsx"), "export default function Page() { fetch('/api'); return null; }\n");
    writeFileSync(join(dir, "apps/lookup/tests/lookup.test.js"), grepOnlyTest);
    assert.equal(
      generatedTestProblems(dir).some((line) => line.startsWith("Fix: apps/lookup/tests/lookup.test.js only reads source files")),
      true,
    );
    const gate = runGate(dir);
    assert.equal(gate.ok, false);
    assert.match(gate.out, /Fix: apps\/lookup\/tests\/lookup\.test\.js only reads source files/);

    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", "grep test"]);
    assert.equal(
      generatedTestProblems(dir).some((line) => line.startsWith("Fix: apps/lookup/tests/lookup.test.js only reads source files")),
      true,
    );

    writeFileSync(
      join(dir, "apps/lookup/tests/lookup.test.js"),
      `const assert = require("node:assert/strict");
const { test } = require("node:test");
test("lookup route responds", async () => {
  const mod = await import("../app/lookup/page.tsx").catch(() => undefined);
  assert.ok(mod === undefined || typeof mod === "object");
});
`,
    );
    assert.equal(generatedTestProblems(dir).some((line) => line.includes("only reads source files")), false);

    writeFileSync(
      join(dir, "apps/lookup/tests/lookup.test.js"),
      `const assert = require("node:assert/strict");
const { test } = require("node:test");
test("lookup http", async () => {
  const response = await fetch("http://127.0.0.1:" + process.env.PORT + "/lookup");
  assert.equal(response.status, 200);
});
`,
    );
    assert.equal(generatedTestProblems(dir).some((line) => line.includes("only reads source files")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const api = scaffold("nestjs");
  try {
    assert.equal(sourceGrepOnlyTest(readFileSync(join(api, "apps/lookup/tests/contract.test.js"), "utf8")), false);
    assert.deepEqual(generatedTestProblems(api), []);
  } finally {
    rmSync(api, { recursive: true, force: true });
  }
});

test("portal startup recovers orphaned building tasks and resets dirty trio checkouts to main", async () => {
  const root = mkdtempSync(join(tmpdir(), "trio-238-root-"));
  const dataDir = join(root, "data");
  try {
    const store = openTeamStore({ team: "team-c", dataDir });
    store.upsertTask({ id: "t1", title: "Alerts web", status: "building", issueUrl: "https://github.com/example/repo/issues/1" });
    store.upsertTask({ id: "t2", title: "Done", status: "qa-passed" });
    store.close();

    const checkout = join(dataDir, "teams", "team-c", "checkout", "example__repo");
    mkdirSync(checkout, { recursive: true });
    writeFileSync(join(checkout, "README.md"), "main\n");
    initRepo(checkout);
    const mainSha = git(checkout, ["rev-parse", "main"]);
    git(checkout, ["checkout", "-q", "-b", "trio/team-c/t1"]);
    writeFileSync(join(checkout, "feature.txt"), "committed on branch\n");
    git(checkout, ["add", "-A"]);
    git(checkout, ["commit", "-q", "-m", "branch work"]);
    const branchSha = git(checkout, ["rev-parse", "HEAD"]);
    writeFileSync(join(checkout, "README.md"), "dirty\n");
    writeFileSync(join(checkout, "debris.txt"), "untracked\n");

    const clean = join(dataDir, "teams", "team-c", "checkout", "example__clean");
    mkdirSync(clean, { recursive: true });
    writeFileSync(join(clean, "README.md"), "main\n");
    initRepo(clean);

    const server = start(0, { root, dataDir });
    await once(server, "listening");
    await new Promise<void>((resolve) => server.close(() => resolve()));

    const after = openTeamStore({ team: "team-c", dataDir });
    const tasks = after.listTasks();
    after.close();
    const recovered = tasks.find((task) => task.id === "t1");
    assert.equal(recovered?.status, "qa-failed");
    assert.equal(recovered?.qaEvidence, CRASH_RECOVERY_MESSAGE);
    assert.equal(recovered?.issueUrl, "https://github.com/example/repo/issues/1");
    assert.equal(tasks.find((task) => task.id === "t2")?.status, "qa-passed");

    assert.equal(git(checkout, ["rev-parse", "--abbrev-ref", "HEAD"]), "main");
    assert.equal(git(checkout, ["rev-parse", "HEAD"]), mainSha);
    assert.equal(git(checkout, ["status", "--porcelain"]), "");
    assert.equal(readFileSync(join(checkout, "README.md"), "utf8"), "main\n");
    assert.equal(existsSync(join(checkout, "debris.txt")), false);
    assert.equal(existsSync(join(checkout, ".git")), true);
    assert.equal(git(checkout, ["rev-parse", "trio/team-c/t1"]), branchSha);
    assert.equal(git(clean, ["rev-parse", "--abbrev-ref", "HEAD"]), "main");

    assert.deepEqual(recoverInterruptedBuilds(dataDir), { tasks: 0, checkouts: 0 });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
