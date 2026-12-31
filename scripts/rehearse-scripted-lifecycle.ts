import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";

import { checkoutPath } from "../platform/workspace/src/config.ts";
import { captureDeliveryProof } from "../platform/workspace/src/delivery-proof.ts";
import { draftEngineeringBrief } from "../platform/workspace/src/planning.ts";
import { indexRepository } from "../platform/workspace/src/repo-index.ts";
import { closeDeliveryWithRecordedReason, mergePullRequest, runEngineer, runQualityAssurance } from "../platform/workspace/src/delivery.ts";
import { overlappingDeliveryProblem, readDeliveryGoals } from "../platform/workspace/src/delivery-overlap.ts";
import type { ModelProvider } from "../platform/model-provider/src/index.ts";
import { command, fixtureDir } from "./replay-builder.ts";
import { DELIVERY_STAMP_REFUSAL } from "../platform/workspace/src/gate-stamp.ts";

const baseline = resolve(process.argv[2] ?? "");
const evidence = resolve(process.argv[3] ?? "");
if (!baseline || !evidence) throw new Error("Usage: rehearse-scripted-lifecycle.ts <prepared-baseline> <evidence-directory>");
mkdirSync(evidence, { recursive: true });
const nl = String.fromCharCode(10);
const git = (dir: string, ...args: string[]) => command(dir, "git", args).out.trim();
const title = "Change the home page text";
const team = "truecontact";
const taskId = createHash("sha256").update(team + ":" + title).digest("hex").slice(0, 12);
const taskBranch = "trio/" + team + "/" + taskId;

const repo = {
  name: "app",
  repo: "example/plumbing",
  defaultBranch: "main",
  stack: "turborepo",
  ownedPaths: ["apps/truecontact-*/**", "packages/truecontact-*/**"],
  sharedPaths: [
    { path: "turbo.json", owner: "truecontact" },
    { path: "pnpm-lock.yaml", owner: "truecontact" },
    { path: "pnpm-workspace.yaml", owner: "truecontact" },
    { path: "package.json", owner: "truecontact" },
    { path: ".github/**", owner: "truecontact" },
    { path: ".trio/**", owner: "truecontact" },
    { path: "packages/eslint-config/**", owner: "truecontact" },
    { path: "packages/typescript-config/**", owner: "truecontact" },
    { path: "packages/ui/**", owner: "truecontact" },
  ],
};

type Pull = { number: number; url: string; headRefName: string; state: string; comments: string[] };

function forgeScript(): string {
  return [
    "#!/usr/bin/env node",
    "const a = process.argv.slice(2);",
    "const fs = require('node:fs');",
    "const statePath = process.env.TRIO_FAKE_PULLS;",
    "const state = fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, 'utf8')) : { next: 1, pulls: [] };",
    "const save = () => fs.writeFileSync(statePath, JSON.stringify(state, null, 2));",
    "if (a[0] === 'issue' && a[1] === 'list') { console.log('[]'); process.exit(0); }",
    "if (a[0] === 'issue' && a[1] === 'create') { console.log('https://github.com/example/plumbing/issues/1'); process.exit(0); }",
    "if (a[0] === 'pr' && a[1] === 'create') {",
    "  const head = a[a.indexOf('--head') + 1];",
    "  const existing = state.pulls.find((pull) => pull.headRefName === head && pull.state === 'open');",
    "  if (existing) { console.error('a pull request already exists: ' + existing.url); console.error(existing.url); process.exit(1); }",
    "  const number = state.next++;",
    "  const url = 'https://github.com/example/plumbing/pull/' + number;",
    "  state.pulls.push({ number, url, headRefName: head, state: 'open', comments: [] });",
    "  save();",
    "  console.log(url);",
    "  process.exit(0);",
    "}",
    "if (a[0] === 'pr' && a[1] === 'list') {",
    "  console.log(JSON.stringify(state.pulls.filter((pull) => pull.state === 'open').map((pull) => ({ number: pull.number, url: pull.url, headRefName: pull.headRefName }))));",
    "  process.exit(0);",
    "}",
    "if (a[0] === 'pr' && a[1] === 'close') {",
    "  const number = Number(a[2]);",
    "  const pull = state.pulls.find((item) => item.number === number);",
    "  if (!pull) { console.error('missing pull'); process.exit(1); }",
    "  pull.state = 'closed';",
    "  const commentAt = a.indexOf('--comment');",
    "  if (commentAt >= 0) pull.comments.push(a[commentAt + 1]);",
    "  save();",
    "  process.exit(0);",
    "}",
    "console.error('Scripted forge does not support: ' + a.slice(0, 2).join(' '));",
    "process.exit(1);",
  ].join(nl);
}

async function runScenario(name: string, scenario: string): Promise<Record<string, unknown>> {
  const dir = join(evidence, name);
  mkdirSync(dir, { recursive: true });
  const scratch = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "trio-lifecycle-"));
  const remotes = join(scratch, "remotes");
  const remote = join(remotes, "example/plumbing.git");
  mkdirSync(join(remotes, "example"), { recursive: true });
  git(scratch, "clone", "--bare", "-q", baseline, remote);
  let revision = git(baseline, "rev-parse", "HEAD");
  git(remote, "update-ref", "refs/heads/main", revision);
  git(remote, "symbolic-ref", "HEAD", "refs/heads/main");
  const pullsPath = join(scratch, "pulls.json");
  writeFileSync(pullsPath, JSON.stringify({ next: 1, pulls: [] }));
  let staleCommit = "";
  if (scenario === "rerun") {
    const seed = join(scratch, "seed");
    git(scratch, "clone", "-q", remote, seed);
    git(seed, "checkout", "-q", "-B", taskBranch, revision);
    writeFileSync(join(seed, "stale-attempt.txt"), "earlier failed attempt\n");
    git(seed, "add", "stale-attempt.txt");
    git(seed, "-c", "user.name=seed", "-c", "user.email=seed@localhost", "commit", "-q", "-m", "earlier failed attempt");
    git(seed, "push", "-q", "origin", taskBranch);
    staleCommit = git(remote, "rev-parse", "refs/heads/" + taskBranch);
    writeFileSync(pullsPath, JSON.stringify({
      next: 4,
      pulls: [{ number: 3, url: "https://github.com/example/plumbing/pull/3", headRefName: taskBranch, state: "open", comments: [] }],
    }));
  }
  if (scenario === "refactor" || scenario === "refactor-marked") {
    const seed = join(scratch, "seed-existing-journey");
    git(scratch, "clone", "-q", remote, seed);
    git(seed, "checkout", "-q", "main");
    mkdirSync(join(seed, "apps/truecontact-web/tests"), { recursive: true });
    writeFileSync(join(seed, "apps/truecontact-web/tests/existing-home.spec.ts"), [
      'import { expect, test } from "@playwright/test";',
      '',
      'test("existing home page shows its saved-changes text", { tag: "@AC1" }, async ({ page }, info) => {',
      '  await page.goto("/");',
      '  const text = page.getByText("Save and see your changes instantly.", { exact: true });',
      '  await expect(text).toBeVisible();',
      '  const width = info.project.name === "mobile-390" ? 390 : 1280;',
      '  expect(page.viewportSize()?.width).toBe(width);',
      '  await expect(text).toBeInViewport();',
      '});',
      ''
    ].join(nl));
    git(seed, "add", "apps/truecontact-web/tests/existing-home.spec.ts");
    git(seed, "-c", "user.name=seed", "-c", "user.email=seed@localhost", "commit", "-q", "-m", "existing home journey");
    git(seed, "push", "-q", "origin", "main");
    revision = git(remote, "rev-parse", "refs/heads/main");
  }
  const bin = join(scratch, "bin");
  mkdirSync(bin);
  copyFileSync(join(fixtureDir, "scripted-lifecycle.cjs"), join(bin, "opencode"));
  chmodSync(join(bin, "opencode"), 0o755);
  writeFileSync(join(bin, "gh"), forgeScript() + nl);
  chmodSync(join(bin, "gh"), 0o755);
  const saved = { ...process.env };
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("AWS_") || key.startsWith("VERCEL_") || ["GH_TOKEN", "GITHUB_TOKEN", "TRIO_API_KEY", "TRIO_TARGET_ROOT", "TRIO_PROVIDER"].includes(key)) delete process.env[key];
  }
  Object.assign(process.env, {
    PATH: bin + delimiter + (saved.PATH ?? ""),
    GITHUB_TOKEN: "stand-in",
    TRIO_DELIVERY_MODE: "github",
    TRIO_BUILDER_DRIVER: "opencode",
    TRIO_TEAMS: team,
    TRIO_TEAM: team,
    TRIO_OPENCODE_BIN: join(bin, "opencode"),
    TRIO_PROVIDER: "openai-compatible",
    TRIO_MODEL: "scripted-builder",
    TRIO_BASE_URL: "http://127.0.0.1:9",
    TRIO_API_KEY: "stand-in",
    TRIO_FAKE_EVIDENCE: dir,
    TRIO_FAKE_PULLS: pullsPath,
    TRIO_SCRIPTED_SCENARIO: scenario,
    TURBO_CONCURRENCY: "2",
    TURBO_UI: "false",
    COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "url.file://" + remotes + "/.insteadOf",
    GIT_CONFIG_VALUE_0: "https://github.com/",
  });
  let modelCalls = 0;
  const provider: ModelProvider = {
    id: "openai-compatible",
    modelId: "scripted-builder",
    complete: async () => { modelCalls += 1; throw new Error("The scripted rehearsal forbids model calls."); },
  };
  const originalFetch = globalThis.fetch;
  let mergedSha = "";
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const match = /^https:\/\/api\.github\.com\/repos\/example\/plumbing\/pulls\/(\d+)\/merge$/.exec(url);
    if (match && init?.method === "PUT") {
      const state = JSON.parse(readFileSync(pullsPath, "utf8")) as { pulls: Pull[] };
      const pull = state.pulls.find((item) => item.number === Number(match[1]));
      if (!pull) return new Response("missing", { status: 404 });
      const merger = join(scratch, "merger");
      git(scratch, "clone", "-q", remote, merger);
      git(merger, "fetch", "-q", "origin", pull.headRefName);
      git(merger, "-c", "user.name=trio-rehearsal", "-c", "user.email=trio-rehearsal@localhost", "merge", "--squash", "FETCH_HEAD");
      git(merger, "-c", "user.name=trio-rehearsal", "-c", "user.email=trio-rehearsal@localhost", "commit", "-q", "-m", "Merge scripted builder change");
      git(merger, "push", "-q", "origin", "main");
      mergedSha = git(remote, "rev-parse", "refs/heads/main");
      pull.state = "merged";
      writeFileSync(pullsPath, JSON.stringify(state, null, 2));
      return new Response(JSON.stringify({ sha: mergedSha, merged: true }), { status: 200, headers: { "content-type": "application/json" } });
    }
    const parsed = new URL(url);
    if (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost") return originalFetch(input, init);
    throw new Error("The scripted rehearsal blocked an external request: " + parsed.origin);
  };
  if (scenario === "cost-cap") {
    const control = join(scratch, "cost-control");
    mkdirSync(control);
    process.env.TRIO_COST_CONTROL_DIR = control;
    writeFileSync(join(control, "budget.json"), JSON.stringify({
      attemptCapUsd: 4, totalCapUsd: 32, previousSpendUsd: 0,
      inputPerMillion: 1, outputPerMillion: 1,
      database: join(control, "usage.db"),
    }));
  } else {
    delete process.env.TRIO_COST_CONTROL_DIR;
  }
  const dataDir = join(scratch, "data");
  mkdirSync(dataDir);
  const teamDir = join(dataDir, "teams", team);
  try {
    const delivered = await runEngineer({
      team,
      title,
      plan: "Change one sentence on the home page and add a browser journey for it.",
      repos: [repo] as Parameters<typeof runEngineer>[0]["repos"],
      teamDir,
      provider,
      dataDir,
      ...(scenario === "refactor-marked" ? { refactorOnly: true } : {}),
    });
    writeFileSync(join(dir, "delivery.json"), JSON.stringify(delivered, null, 2) + nl);
    const checkout = checkoutPath(teamDir, repo as Parameters<typeof checkoutPath>[1]);
    const head = existsSync(join(checkout, ".git")) ? git(checkout, "rev-parse", "HEAD") : "";
    const branchNow = existsSync(join(checkout, ".git")) ? git(checkout, "rev-parse", "--abbrev-ref", "HEAD") : "";
    const base = existsSync(join(checkout, ".git")) ? git(checkout, "merge-base", "HEAD", revision) : "";
    const turns = existsSync(join(dir, "builder.jsonl"))
      ? readFileSync(join(dir, "builder.jsonl"), "utf8").trim().split(nl).filter(Boolean).map((line) => JSON.parse(line) as { event: string; continuation?: boolean; promptStart?: string; prompt?: string; output?: string; head?: string; previous?: string; command?: string; status?: number })
      : [];
    writeFileSync(join(dir, "checkout.json"), JSON.stringify({ head, branchNow, base, revision, staleCommit, deliveredBranch: delivered.branch, deliveredCommit: delivered.commit }, null, 2) + nl);
    const pulls = JSON.parse(readFileSync(pullsPath, "utf8")) as { pulls: Pull[] };
    writeFileSync(join(dir, "pulls.json"), JSON.stringify(pulls, null, 2) + nl);
    assert.equal(modelCalls, 0);
    const initialTurns = turns.filter((turn) => turn.event === "turn");
    assert.equal(initialTurns[0]?.head, revision, "Builder did not start from the default branch.");
    if (scenario === "refactor") {
      const expected = "Fix: product source changed without adding or updating an automated test under tests/. Add or update a runtime automated test that covers the changed behaviour.";
      const retry = initialTurns[1];
      assert.ok(retry, JSON.stringify(delivered.checks, null, 2));
      assert.equal(retry.prompt, "The deterministic gates failed. Read the raw failure output below, inspect the relevant files, and fix the cause." + nl + nl + expected);
      writeFileSync(join(dir, "refusal.txt"), retry.prompt ?? "");
      const productGate = turns.find((turn) => turn.event === "command" && turn.command === "pnpm run gate");
      assert.equal(productGate?.status, 1);
      assert.deepEqual([...(new Set(String(productGate?.output ?? "").split(nl).map((line) => line.trim()).filter((line) => line.startsWith("Fix: "))))], ["Fix: product source changed without adding or updating an automated test under tests/."]);
      assert.equal(delivered.pullUrl, "");
      assert.equal(delivered.commit, "");
      assert.deepEqual(pulls.pulls, []);
      assert.deepEqual(git(remote, "for-each-ref", "--format=%(refname)", "refs/heads/trio"), "");
      assert.equal(delivered.checks.find((check) => check.name === "generate")?.ok, false);
      assert.equal(delivered.checks.find((check) => check.name === "generate")?.detail.trim().endsWith(expected), true, delivered.checks.map((check) => check.detail).join(nl));
      writeFileSync(join(dir, "recorded-refusal.json"), JSON.stringify({ message: expected }, null, 2) + nl);
      return { scenario: name, ok: true, modelCalls, pullUrl: delivered.pullUrl, message: expected, checks: delivered.checks };
    }
    for (const check of delivered.checks) console.log(name + " " + check.name + ": " + (check.ok ? "pass" : "FAIL"));
    assert.equal(delivered.checks.every((check) => check.ok), true, JSON.stringify(delivered.checks.filter((check) => !check.ok), null, 2));
    assert.ok(delivered.pullUrl, "No pull request was created");
    assert.equal(base, revision, "checkout base is not the default branch");
    if (scenario === "fresh" || scenario === "stamp" || scenario === "amend" || scenario === "merge" || scenario === "cost-cap") {
      assert.equal(delivered.branch, taskBranch);
    }
    if (scenario === "stamp") {
      const turnEvents = turns.filter((turn) => turn.event === "turn");
      assert.equal(turnEvents.length, 2);
      assert.equal(turnEvents[0]?.continuation, false);
      assert.equal(turnEvents[1]?.continuation, true);
      assert.equal(turnEvents[1]?.prompt, DELIVERY_STAMP_REFUSAL);
    }
    if (scenario === "amend") {
      const amendments = turns.filter((turn) => turn.event === "amend");
      assert.equal(amendments.length, 1);
      const amendment = amendments[0]!;
      assert.ok(amendment.head && amendment.previous);
      assert.notEqual(amendment.head, amendment.previous);
      assert.equal(git(checkout, "log", "-1", "--format=%s", amendment.head), "scripted amended commit");
      assert.equal(spawnSync("git", ["-C", checkout, "merge-base", "--is-ancestor", amendment.head, delivered.commit]).status, 0);
      assert.equal(git(remote, "rev-parse", "refs/heads/" + delivered.branch), delivered.commit);
      writeFileSync(join(dir, "amend.json"), JSON.stringify({ amendment, deliveredCommit: delivered.commit }, null, 2) + nl);
    }
    if (scenario === "rerun") {
      assert.notEqual(delivered.branch, taskBranch);
      assert.equal(delivered.branch.startsWith(taskBranch + "-"), true);
      assert.notEqual(head, staleCommit);
      const staleIsAncestor = spawnSync("git", ["-C", checkout, "merge-base", "--is-ancestor", staleCommit, "HEAD"]);
      assert.notEqual(staleIsAncestor.status, 0, "stale published commit is an ancestor of the rerun");
      const earlier = pulls.pulls.find((pull) => pull.number === 3);
      assert.equal(earlier?.state, "closed");
      assert.equal(earlier?.comments.some((comment) => comment.includes(delivered.pullUrl)), true);
      assert.equal(git(remote, "rev-parse", "refs/heads/" + taskBranch), staleCommit);
    }
    if (scenario === "refactor-marked") {
      const brief = draftEngineeringBrief({ request: title, index: indexRepository(checkout) });
      const proof = await captureDeliveryProof({
        teamDir,
        commit: delivered.commit,
        criteria: brief.acceptance.userFacing.map((item) => item.id),
        acceptance: brief.acceptance,
        repos: [repo] as Parameters<typeof captureDeliveryProof>[0]["repos"],
      });
      writeFileSync(join(dir, "proof.json"), JSON.stringify(proof, null, 2) + nl);
      const waiver = "Waived test-change rule: the task is marked refactor-only, so a product source change without a test path change is allowed when the existing gate passes.";
      assert.equal(proof.ok, true, proof.detail);
      assert.equal(proof.detail, "Proof captured from the running app for commit " + delivered.commit.slice(0, 12) + "." + nl + waiver);
      const gate = turns.find((turn) => turn.event === "command" && turn.command === "pnpm run gate");
      assert.equal(gate?.status, 0);
      const changed = git(checkout, "diff", "--name-only", revision, delivered.commit).split(nl).filter(Boolean);
      assert.equal(changed.includes("apps/truecontact-web/app/page.tsx"), true, changed.join(","));
      assert.deepEqual(changed.filter((file) => file.includes("/tests/") || file.includes(".spec.")), ["apps/truecontact-web/tests/home.spec.ts"], changed.join(","));
      return { scenario: name, ok: true, modelCalls, pullUrl: delivered.pullUrl, branch: delivered.branch, commit: delivered.commit, proofDetail: proof.detail, changed };
    }
    if (scenario === "cost-cap") {
      const control = process.env.TRIO_COST_CONTROL_DIR ?? "";
      assert.equal(initialTurns.length, 1);
      assert.equal(existsSync(join(control, "cap-reached.json")), true);
      assert.equal(turns.some((turn) => turn.event === "extra-call"), false);
      assert.equal(turns.some((turn) => turn.event === "cost-cap"), true);
      const phase = JSON.parse(readFileSync(join(control, "phase.json"), "utf8")) as { phase: string; stamped: boolean };
      assert.equal(phase.phase, "delivering");
      assert.equal(phase.stamped, true);
      writeFileSync(join(dir, "cost-control.json"), JSON.stringify({ phase, capReached: JSON.parse(readFileSync(join(control, "cap-reached.json"), "utf8")), builderTurns: initialTurns.length }, null, 2) + nl);
    }
    let proofOk: boolean | undefined;
    let mergedCommit = "";
    if (scenario === "merge" || scenario === "cost-cap") {
      const qa = await runQualityAssurance({ commit: delivered.commit, checks: delivered.checks, urls: [], mode: "github" });
      assert.equal(qa.verdict, "pass", JSON.stringify(qa));
      const brief = draftEngineeringBrief({ request: title, index: indexRepository(checkout) });
      const proof = await captureDeliveryProof({
        teamDir,
        commit: delivered.commit,
        criteria: brief.acceptance.userFacing.map((item) => item.id),
        acceptance: brief.acceptance,
        repos: [repo] as Parameters<typeof captureDeliveryProof>[0]["repos"],
      });
      writeFileSync(join(dir, "proof.json"), JSON.stringify(proof, null, 2) + nl);
      assert.equal(proof.ok, true, proof.detail);
      proofOk = proof.ok;
      const merged = await mergePullRequest({ pullUrl: delivered.pullUrl, title, teamDir });
      assert.equal(readDeliveryGoals(teamDir).find((item) => item.pullUrl === delivered.pullUrl)?.state, "merged");
      assert.equal(merged.ok, true, JSON.stringify(merged));
      assert.equal(git(remote, "rev-parse", "main"), mergedSha);
      assert.equal(git(remote, "show", "main:apps/truecontact-web/app/page.tsx"), git(checkout, "show", delivered.commit + ":apps/truecontact-web/app/page.tsx"));
      const mergedPulls = JSON.parse(readFileSync(pullsPath, "utf8")) as { pulls: Pull[] };
      writeFileSync(join(dir, "pulls.json"), JSON.stringify(mergedPulls, null, 2) + nl);
      assert.equal(mergedPulls.pulls.find((pull) => pull.url === delivered.pullUrl)?.state, "merged");
      assert.notEqual(mergedSha, revision);
      mergedCommit = mergedSha;
    }
    if (scenario === "overlap") {
      const again = await runEngineer({
        team,
        title,
        plan: "Change one sentence on the home page and add a browser journey for it.",
        repos: [repo] as Parameters<typeof runEngineer>[0]["repos"],
        teamDir,
        provider,
        dataDir,
      });
      const refusal = again.checks.find((check) => check.name === "overlapping-delivery");
      assert.equal(refusal?.ok, false, JSON.stringify(again.checks));
      assert.equal(String(refusal?.detail ?? "").includes("still open or unresolved"), true, String(refusal?.detail ?? ""));
      assert.deepEqual(readDeliveryGoals(teamDir).filter((item) => item.state === "open").map((item) => item.pullUrl), [delivered.pullUrl]);
      const turnsAfter = readFileSync(join(dir, "builder.jsonl"), "utf8").trim().split(nl).filter(Boolean).length;
      assert.equal(turnsAfter, turns.length);
      const reason = "superseded: journeys not mapped to AC ids; builder gate now enforces mapping";
      const closing = closeDeliveryWithRecordedReason({ teamDir, pullUrl: delivered.pullUrl, reason, goal: title });
      assert.equal(closing.ok, true, closing.detail);
      const closed = readDeliveryGoals(teamDir).find((item) => item.pullUrl === delivered.pullUrl);
      assert.equal(closed?.state, "closed");
      assert.equal(closed?.reason, reason);
      assert.equal(overlappingDeliveryProblem(teamDir, title), undefined);
      const afterPulls = JSON.parse(readFileSync(pullsPath, "utf8")) as { pulls: Pull[] };
      assert.equal(afterPulls.pulls.length, pulls.pulls.length);
      assert.equal(afterPulls.pulls.find((pull) => pull.url === delivered.pullUrl)?.state, "closed");
      writeFileSync(join(dir, "overlap.json"), JSON.stringify({ refusal: refusal?.detail, closed, pulls: afterPulls.pulls }, null, 2) + nl);
      return { scenario: name, ok: true, modelCalls, pullUrl: delivered.pullUrl, refusal: refusal?.detail, closed };
    }
    return { scenario: name, ok: true, modelCalls, pullUrl: delivered.pullUrl, branch: delivered.branch, commit: delivered.commit, base, revision, proofOk, mergedCommit };
  } finally {
    globalThis.fetch = originalFetch;
    process.env = saved;
    if (process.env.TRIO_KEEP_REHEARSAL !== "1") rmSync(scratch, { recursive: true, force: true });
  }
}

const scenarios: [string, string][] = [
  ["a-fresh", "fresh"],
  ["b-stamp-retry", "stamp"],
  ["c-amend", "amend"],
  ["d-rerun-open-pr", "rerun"],
  ["e1-refactor-marked", "refactor-marked"],
  ["e2-refactor-unmarked", "refactor"],
  ["f-merge", "merge"],
  ["g-cost-cap", "cost-cap"],
  ["h-overlap", "overlap"],
];
const results: Record<string, unknown>[] = [];
let failed = false;
const selected = (process.env.TRIO_SCRIPTED_SCENARIOS ?? "").split(",").filter(Boolean);
for (const [name, scenario] of scenarios.filter(([name]) => selected.length === 0 || selected.includes(name))) {
  console.log("Lifecycle scenario " + name);
  try {
    const result = await runScenario(name, scenario);
    results.push(result);
    writeFileSync(join(evidence, name, "result.json"), JSON.stringify(result, null, 2) + nl);
    console.log("Lifecycle scenario " + name + " passed");
  } catch (error) {
    failed = true;
    const detail = error instanceof Error ? error.stack ?? error.message : String(error);
    const result = { scenario: name, ok: false, detail };
    results.push(result);
    mkdirSync(join(evidence, name), { recursive: true });
    writeFileSync(join(evidence, name, "result.json"), JSON.stringify(result, null, 2) + nl);
    console.error("Lifecycle scenario " + name + " failed");
    console.error(detail);
  }
}
writeFileSync(join(evidence, "summary.json"), JSON.stringify({ ok: !failed, results }, null, 2) + nl);
if (failed) process.exit(1);
console.log("Scripted lifecycle rehearsal passed. Evidence: " + evidence);
