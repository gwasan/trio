import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";

import type { ModelProvider } from "../../model-provider/src/index.ts";
import { acceptancePlanFromGoal } from "../src/acceptance-ids.ts";
import { checkoutPath } from "../src/config.ts";
import { overlappingDeliveryProblem, readDeliveryGoals } from "../src/delivery-overlap.ts";
import { captureDeliveryProof, proofProblems } from "../src/delivery-proof.ts";
import { closeDeliveryWithRecordedReason, mergePullRequest, runEngineer } from "../src/delivery.ts";
import type { TargetRepo } from "../src/schema.ts";
import { linkBrowserCheckers } from "./fixture-browser-checkers.ts";
import { attachProductGate } from "../src/product-gate.ts";

process.env.TRIO_BUILDER_DRIVER = "tool-loop";

const repo: TargetRepo = { name: "shop", repo: "example/shop", defaultBranch: "main" };
const goal = "Show the Ready heading";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=seed", "-c", "user.email=seed@localhost", ...args], { cwd, encoding: "utf8" }).trim();
}

type Kind = "backend" | "untagged" | "tagged";

function files(kind: Kind): { path: string; content: string }[] {
  const out = [
    {
      path: "package.json",
      content: JSON.stringify({
        type: "module",
        scripts: { test: "node --test tests/health.test.js", start: "node src/server.js" },
        devDependencies: { "@playwright/test": "1.66.0", "@axe-core/playwright": "4.14.1" },
      }, null, 2) + "\n",
    },
    {
      path: ".gitignore",
      content: "node_modules/\ntest-results/\nplaywright-report/\n",
    },
    {
      path: "src/server.js",
      content: [
        'import { createServer } from "node:http";',
        'const port = Number(process.env.PORT ?? 3000);',
        'createServer((req, res) => {',
        '  if (req.url === "/health") {',
        '    res.writeHead(200, { "content-type": "application/json" });',
        '    res.end(JSON.stringify({ status: "ok" }));',
        '    return;',
        '  }',
        '  if (req.url === "/favicon.ico") {',
        '    res.writeHead(204);',
        '    res.end();',
        '    return;',
        '  }',
        '  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });',
        '  res.end("<!doctype html><html lang=\\"en\\"><head><title>Ready</title><meta name=\\"viewport\\" content=\\"width=device-width, initial-scale=1\\"></head><body><main><h1>Ready</h1></main></body></html>");',
        '}).listen(port, "0.0.0.0");',
        "",
      ].join("\n"),
    },
    {
      path: "tests/health.test.js",
      content: 'import assert from "node:assert/strict";\nimport { test } from "node:test";\ntest("health payload is ok", () => {\n  assert.equal(JSON.stringify({ status: "ok" }), \'{"status":"ok"}\');\n});\n',
    },
    {
      path: "Dockerfile",
      content: 'FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nEXPOSE 3000\nUSER node\nHEALTHCHECK CMD true\nCMD ["node", "src/server.js"]\n',
    },
  ];
  if (kind !== "backend") {
    out.push({
      path: "playwright.config.mjs",
      content: 'export default { testDir: ".", testMatch: "tests/**/*.spec.js" };\n',
    });
    const journey = 'test("home page shows Ready", async ({ page }) => {\n  await page.goto("/");\n  await expect(page.getByRole("heading", { name: "Ready" })).toBeVisible();\n});\n';
    out.push({
      path: "tests/home.spec.js",
      content: 'import { expect, test } from "@playwright/test";\n' + (kind === "tagged" ? 'test.describe("Product home", { tag: "@AC1" }, () => {\n' + journey + '});\n' : journey),
    });
  }
  return out;
}

async function withFixture(body: (fixture: {
  scratch: string;
  teamDir: string;
  checkout: string;
  deliver: (kind: Kind, fail?: boolean, humanGoal?: string) => ReturnType<typeof runEngineer>;
  pulls: () => { number: number; state: string; comments: string[] }[];
  setCloseFailure: (value: boolean) => void;
  providerCalls: () => number;
}) => Promise<void>): Promise<void> {
  const scratch = mkdtempSync(join(tmpdir(), "trio-scope-"));
  const saved = { ...process.env };
  const savedFetch = globalThis.fetch;
  try {
    const remotes = join(scratch, "remotes");
    const seed = join(scratch, "seed");
    mkdirSync(seed, { recursive: true });
    git(seed, "init", "-b", "main");
    writeFileSync(join(seed, "README.md"), "shop\n");
    git(seed, "add", ".");
    git(seed, "commit", "-m", "seed");
    mkdirSync(join(remotes, "example"), { recursive: true });
    git(scratch, "clone", "--bare", "-q", seed, join(remotes, "example/shop.git"));

    const bin = join(scratch, "bin");
    mkdirSync(bin);
    const statePath = join(scratch, "pulls.json");
    writeFileSync(statePath, "[]");
    const forge = [
      "#!" + process.execPath,
      'const fs = require("node:fs");',
      "const a = process.argv.slice(2);",
      "const path = " + JSON.stringify(statePath) + ";",
      'const pulls = JSON.parse(fs.readFileSync(path, "utf8"));',
      "const save = () => fs.writeFileSync(path, JSON.stringify(pulls));",
      'if (a[0] === "issue" && a[1] === "create") { console.log("https://github.com/example/shop/issues/1"); process.exit(0); }',
      'if (a[0] === "issue" && a[1] === "list") { console.log("[]"); process.exit(0); }',
      'if (a[0] === "pr" && a[1] === "list") { console.log("[]"); process.exit(0); }',
      'if (a[0] === "pr" && a[1] === "create") {',
      "  const number = pulls.length + 1;",
      '  pulls.push({ number, state: "open", comments: [] });',
      "  save();",
      '  console.log("https://github.com/example/shop/pull/" + number);',
      "  process.exit(0);",
      "}",
      'if (a[0] === "pr" && a[1] === "close") {',
      "  if (fs.existsSync(path + \".fail\")) { console.error(\"close failed\"); process.exit(1); }",
      "  const pull = pulls.find((item) => item.number === Number(a[2]));",
      '  if (!pull) process.exit(1);',
      '  pull.state = "closed";',
      '  const at = a.indexOf("--comment");',
      "  if (at >= 0) pull.comments.push(a[at + 1]);",
      "  save();",
      "  process.exit(0);",
      "}",
      'console.error("unsupported forge command: " + a.slice(0, 2).join(" "));',
      "process.exit(1);",
    ].join("\n");
    writeFileSync(join(bin, "gh"), forge);
    chmodSync(join(bin, "gh"), 0o755);
    Object.assign(process.env, {
      PATH: bin + delimiter + (process.env.PATH ?? ""),
      GITHUB_TOKEN: "stand-in",
      TRIO_DELIVERY_MODE: "github",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "url.file://" + remotes + "/.insteadOf",
      GIT_CONFIG_VALUE_0: "https://github.com/",
    });
    delete process.env.TRIO_COST_CONTROL_DIR;
    const teamDir = join(scratch, "data/teams/team-a");
    let calls = 0;
    await body({
      scratch,
      teamDir,
      checkout: checkoutPath(teamDir, repo),
      deliver: async (kind, fail = false, humanGoal = goal) => {
        const provider: ModelProvider = {
          id: "openai-compatible",
          modelId: "stub-engineer",
          async complete() {
            calls += 1;
            if (fail) throw new Error("scripted builder failure");
            return JSON.stringify({
              files: files(kind),
              summary: "Add the Ready page.",
              testCommand: "node --test tests/health.test.js",
              dockerfilePath: "Dockerfile",
            });
          },
        };
        return runEngineer({ team: "team-a", title: humanGoal, humanGoal, repos: [repo], teamDir, provider });
      },
      pulls: () => JSON.parse(readFileSync(statePath, "utf8")) as { number: number; state: string; comments: string[] }[],
      setCloseFailure: (value) => {
        if (value) writeFileSync(statePath + ".fail", "");
        else rmSync(statePath + ".fail", { force: true });
      },
      providerCalls: () => calls,
    });
  } finally {
    globalThis.fetch = savedFetch;
    process.env = saved;
    rmSync(scratch, { recursive: true, force: true });
  }
}

function failures(result: Awaited<ReturnType<typeof runEngineer>>): string {
  return JSON.stringify(result.checks.filter((check) => !check.ok), null, 2);
}

test("a backend fixture delivers and reports its criterion as excluded because no browser app is in scope", async () => {
  await withFixture(async (f) => {
    const delivered = await f.deliver("backend");
    assert.equal(delivered.checks.every((check) => check.ok), true, failures(delivered));
    assert.equal(delivered.pullUrl, "https://github.com/example/shop/pull/1");
    const acceptance = acceptancePlanFromGoal(goal, []);
    const proof = await captureDeliveryProof({ teamDir: f.teamDir, commit: delivered.commit, criteria: ["AC1"], acceptance, repos: [repo] });
    assert.equal(proof.ok, true, proof.detail);
    assert.deepEqual(proof.manifest?.excluded, [{ criterion: "AC1", text: goal, reason: "no browser app in delivery scope" }]);
    assert.match(proof.detail, /AC1.*no browser app in delivery scope/);
    assert.deepEqual(proofProblems({ teamDir: f.teamDir, commit: delivered.commit, criteria: ["AC1"], checkouts: [{ repo: repo.repo, dir: f.checkout }] }), []);
    const gateEnv = { ...process.env };
    delete gateEnv.NODE_TEST_CONTEXT;
    const gate = spawnSync(process.execPath, ["scripts/trio-product-gate.mjs"], { cwd: f.checkout, encoding: "utf8", env: gateEnv, timeout: 300000 });
    const output = String(gate.stdout ?? "") + String(gate.stderr ?? "");
    assert.equal(gate.status, 0, output);
    const log = existsSync(join(f.checkout, ".git/trio-gate-full.log")) ? readFileSync(join(f.checkout, ".git/trio-gate-full.log"), "utf8") : "";
    assert.match(output + log, /no browser app in delivery scope/);
  });
});

async function webFixture(kind: "tagged" | "untagged", body: (fixture: {
  teamDir: string;
  checkout: string;
  commit: string;
  gate: () => { status: number | null; output: string };
}) => Promise<void>): Promise<void> {
  const teamDir = mkdtempSync(join(tmpdir(), "trio-web-scope-"));
  const checkout = checkoutPath(teamDir, repo);
  try {
    const put = (list: { path: string; content: string }[]) => {
      for (const file of list) {
        mkdirSync(dirname(join(checkout, file.path)), { recursive: true });
        writeFileSync(join(checkout, file.path), file.content);
      }
    };
    mkdirSync(checkout, { recursive: true });
    put(files("tagged").map((file) => {
      if (file.path === "src/server.js") return { ...file, content: file.content.replaceAll("<h1>Ready</h1>", "<h1>Waiting</h1>") };
      if (file.path === "tests/health.test.js") return { ...file, content: file.content.replace("health payload is ok", "health payload is valid") };
      return file;
    }));
    linkBrowserCheckers(checkout);
    attachProductGate(checkout);
    git(checkout, "init", "-b", "main");
    git(checkout, "add", ".");
    git(checkout, "commit", "-m", "initial page");
    git(checkout, "checkout", "-b", "trio/team-a/web");
    put(files(kind));
    attachProductGate(checkout);
    writeFileSync(join(checkout, ".git/trio-acceptance.json"), JSON.stringify({ ids: ["AC1"], browserRequired: true }) + "\n");
    git(checkout, "add", ".");
    git(checkout, "commit", "-m", "show the Ready heading");
    const commit = git(checkout, "rev-parse", "HEAD");
    await body({
      teamDir,
      checkout,
      commit,
      gate: () => {
        const env = { ...process.env };
        delete env.NODE_TEST_CONTEXT;
        delete env.TRIO_EVALUATOR;
        const ran = spawnSync("npm", ["run", "gate"], { cwd: checkout, encoding: "utf8", env, timeout: 300000 });
        return { status: ran.status, output: String(ran.stdout ?? "") + String(ran.stderr ?? "") };
      },
    });
  } finally {
    rmSync(teamDir, { recursive: true, force: true });
  }
}

test("a web delivery with an unmapped criterion fails with the exact message", async () => {
  await webFixture("untagged", async (f) => {
    const gate = f.gate();
    assert.notEqual(gate.status, 0, gate.output);
    assert.equal(gate.output.split("\n").some((line) => line.trim() === "Fix: acceptance criterion has no journey: AC1"), true, gate.output);
    assert.equal(existsSync(join(f.checkout, ".git/trio-gate-pass")), false);
    const acceptance = acceptancePlanFromGoal(goal, []);
    const proof = await captureDeliveryProof({ teamDir: f.teamDir, commit: f.commit, criteria: ["AC1"], acceptance, repos: [repo] });
    assert.equal(proof.ok, false, proof.detail);
    assert.equal(proof.detail, "Fix: acceptance criterion has no journey: AC1");
  });
});

test("a describe-tagged web delivery passes both the builder gate and proof", async () => {
  await webFixture("tagged", async (f) => {
    const gate = f.gate();
    assert.equal(gate.status, 0, gate.output);
    assert.equal(existsSync(join(f.checkout, ".git/trio-gate-pass")), true);
    const acceptance = acceptancePlanFromGoal(goal, []);
    const proof = await captureDeliveryProof({ teamDir: f.teamDir, commit: f.commit, criteria: ["AC1"], acceptance, repos: [repo] });
    assert.equal(proof.ok, true, proof.detail);
    assert.equal(proof.manifest?.shots[0]?.criterion, "AC1");
    assert.equal(proof.manifest?.shots[0]?.journey, "tests/home.spec.js");
    assert.equal(proof.manifest?.shots[0]?.passed, true);
    assert.deepEqual(proofProblems({ teamDir: f.teamDir, commit: f.commit, criteria: ["AC1"], checkouts: [{ repo: repo.repo, dir: f.checkout }] }), []);
  });
});

test("a retry without a pull request continues, and an opened pull request blocks until it is merged", async () => {
  await withFixture(async (f) => {
    const failed = await f.deliver("backend", true);
    assert.equal(failed.pullUrl, "");
    assert.deepEqual(readDeliveryGoals(f.teamDir), []);

    const first = await f.deliver("backend");
    assert.equal(first.checks.every((check) => check.ok), true, failures(first));
    assert.deepEqual(readDeliveryGoals(f.teamDir), [{ goal, state: "open", pullUrl: first.pullUrl }]);

    const before = f.providerCalls();
    const refused = await f.deliver("backend");
    const refusal = refused.checks.find((check) => check.name === "overlapping-delivery");
    assert.equal(refusal?.ok, false);
    assert.equal(String(refusal?.detail).includes(first.pullUrl), true);
    assert.equal(f.providerCalls(), before);
    assert.equal(f.pulls().length, 1);

    globalThis.fetch = async () => new Response("failed", { status: 500 });
    const unsuccessful = await mergePullRequest({ pullUrl: first.pullUrl, teamDir: f.teamDir });
    assert.equal(unsuccessful.ok, false);
    assert.equal(readDeliveryGoals(f.teamDir)[0]?.state, "open");

    globalThis.fetch = async () => new Response(JSON.stringify({ sha: first.commit, merged: true }), { status: 200 });
    const merged = await mergePullRequest({ pullUrl: first.pullUrl, teamDir: f.teamDir });
    assert.equal(merged.ok, true);
    assert.deepEqual(readDeliveryGoals(f.teamDir), [{ goal, state: "merged", pullUrl: first.pullUrl }]);
    assert.equal(overlappingDeliveryProblem(f.teamDir, goal), undefined);

    const next = await f.deliver("backend");
    assert.equal(next.checks.some((check) => check.name === "overlapping-delivery"), false, failures(next));
  });
});

test("closing with a reason closes the pull request and records the reason with or without an earlier record", async () => {
  await withFixture(async (f) => {
    const first = await f.deliver("backend");
    assert.notEqual(first.pullUrl, "", failures(first));
    const reason = "superseded: journeys not mapped to AC ids; builder gate now enforces mapping";

    const empty = closeDeliveryWithRecordedReason({ teamDir: f.teamDir, pullUrl: first.pullUrl, reason: "  ", goal });
    assert.equal(empty.ok, false);
    assert.equal(f.pulls()[0]?.state, "open");

    f.setCloseFailure(true);
    const failed = closeDeliveryWithRecordedReason({ teamDir: f.teamDir, pullUrl: first.pullUrl, reason, goal });
    assert.equal(failed.ok, false);
    assert.equal(readDeliveryGoals(f.teamDir)[0]?.state, "open");
    f.setCloseFailure(false);

    const closed = closeDeliveryWithRecordedReason({ teamDir: f.teamDir, pullUrl: first.pullUrl, reason, goal });
    assert.equal(closed.ok, true, closed.detail);
    assert.equal(f.pulls()[0]?.state, "closed");
    assert.deepEqual(readDeliveryGoals(f.teamDir), [{ goal, state: "closed", pullUrl: first.pullUrl, reason }]);

    const second = await f.deliver("backend");
    assert.notEqual(second.pullUrl, "", failures(second));
    rmSync(join(f.teamDir, "delivery-goals.json"));
    const legacy = closeDeliveryWithRecordedReason({ teamDir: f.teamDir, pullUrl: second.pullUrl, reason, goal });
    assert.equal(legacy.ok, true, legacy.detail);
    assert.equal(f.pulls().at(-1)?.state, "closed");
    assert.deepEqual(f.pulls().at(-1)?.comments, ["Closed with recorded reason: " + reason]);
    assert.deepEqual(readDeliveryGoals(f.teamDir), [{ goal, state: "closed", pullUrl: second.pullUrl, reason }]);
  });
});

test("an incomplete acceptance criterion is refused before any builder model call", async () => {
  await withFixture(async (f) => {
    const refused = await f.deliver("backend", false, "Show the Ready heading. Show the result TBD.");
    assert.deepEqual(refused.checks.map((check) => [check.name, check.ok]), [["acceptance-schema", false]]);
    assert.match(refused.checks[0]?.detail ?? "", /AC2 has an ambiguous outcome/);
    assert.equal(f.providerCalls(), 0);
    assert.equal(f.pulls().length, 0);
  });
});
