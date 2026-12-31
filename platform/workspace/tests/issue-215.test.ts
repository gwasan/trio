import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";

import { openTeamStore } from "../../team-store/src/index.ts";
import { deployCard } from "../src/cards.ts";
import { buildPullRequestBody, githubIssueTitle, runEngineer } from "../src/delivery.ts";
import { handleSelect } from "../src/engine.ts";

const MERGE_SHA = "abcdef1234567890abcdef1234567890abcdef12";
const PULL_URL = "https://github.com/example/shop/pull/12";
const ISSUE_URL = "https://github.com/example/shop/issues/7";
const APPROVAL_LEAD =
  "Thanks, the stateless seeded registry option sounds right. Please build GET /api/v1/lookup for catalog record verification.";

function git(cwd: string, ...args: string[]): string {
  const identity = ["-c", "user.name=seed", "-c", "user.email=seed@localhost"];
  return execFileSync("git", [...identity, ...args], { cwd, encoding: "utf8" }).trim();
}

function restoreEnv(saved: NodeJS.ProcessEnv): void {
  for (const key of Object.keys(process.env)) {
    if (!(key in saved)) delete process.env[key];
  }
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function lastAssistant(store: ReturnType<typeof openTeamStore>) {
  return store.listMessages("chief-of-staff").filter((message) => message.role === "assistant").at(-1);
}

function seedDeploy(store: ReturnType<typeof openTeamStore>, pullUrl: string): string {
  const taskId = "task-merge-1";
  store.upsertTask({
    id: taskId,
    title: "Add GET /api/v1/lookup",
    status: "qa-passed",
    issueUrl: ISSUE_URL,
    pullUrl,
    qaVerdict: "pass",
    qaEvidence: "[]",
  });
  const card = deployCard("deploy-merge-1", taskId);
  store.appendMessage({
    bot: "chief-of-staff",
    role: "assistant",
    text: "Quality Assurance passed. Choose whether to merge and deploy.",
    blocks: [{ kind: "option-card", payload: card }],
  });
  const commit = "b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3";
  const teamDir = dirname(store.file);
  const proofDir = join(teamDir, "proof", commit);
  mkdirSync(proofDir, { recursive: true });
  const criterion = "The lookup route returns the record";
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...Buffer.alloc(120, 1)]);
  writeFileSync(join(proofDir, "journey.webm"), Buffer.from([0x1a, 0x45, 0xdf, 0xa3, ...Buffer.alloc(120, 2)]));
  writeFileSync(join(proofDir, "ac1-desktop.png"), png);
  writeFileSync(join(proofDir, "ac1-390.png"), png);
  writeFileSync(join(proofDir, "ac1-trace.zip"), Buffer.from([0x50, 0x4b, 0x03, 0x04, ...Buffer.alloc(120, 3)]));
  writeFileSync(join(proofDir, "manifest.json"), JSON.stringify({
    commit,
    commits: {},
    criteria: [criterion],
    recording: "journey.webm",
    shots: [{ criterion, journey: "tests/lookup.spec.ts", passed: true, desktop: "ac1-desktop.png", mobile: "ac1-390.png", trace: "ac1-trace.zip" }],
    files: {},
  }));
  writeFileSync(join(teamDir, "proof", "task-" + taskId + ".json"), JSON.stringify({ commit, criteria: [criterion] }));
  return card.id;
}

test("githubIssueTitle skips conversational approval lead-ins and picks the feature sentence", () => {
  const title = githubIssueTitle(APPROVAL_LEAD, "");
  assert.equal(title.length <= 80, true);
  assert.match(title, /GET \/api\/v1\/lookup/);
  assert.match(title, /catalog record verification/i);
  assert.equal(/sounds right|looks good|works for me|go ahead|approved/i.test(title), false);
  assert.equal(title.toLowerCase().includes("stateless seeded registry option"), false);
  const fromPlanLead = githubIssueTitle(APPROVAL_LEAD, "Thanks, the stateless seeded registry option sounds right.");
  assert.match(fromPlanLead, /GET \/api\/v1\/lookup/);
  assert.equal(/sounds right/i.test(fromPlanLead), false);
  const recovered = githubIssueTitle(
    "Thanks, the stateless seeded registry option sounds right.",
    "Add GET /api/v1/lookup for catalog record verification.",
  );
  assert.match(recovered, /GET \/api\/v1\/lookup/);
  assert.equal(/sounds right/i.test(recovered), false);
  for (const lead of [
    "Looks good. Please build GET /api/v1/lookup for catalog record verification.",
    "That works for me. Please build GET /api/v1/lookup for catalog record verification.",
    "Go ahead. Please build GET /api/v1/lookup for catalog record verification.",
    "Let's do that. Please build GET /api/v1/lookup for catalog record verification.",
    "Approved. Please build GET /api/v1/lookup for catalog record verification.",
  ]) {
    const picked = githubIssueTitle(lead, "");
    assert.match(picked, /GET \/api\/v1\/lookup/);
    assert.equal(/looks good|works for me|go ahead|let's do that|approved/i.test(picked), false);
  }
});

test("pull request body closes the Trio-created GitHub issue", () => {
  const body = buildPullRequestBody({
    team: "team-a",
    humanGoal: "Add GET /api/v1/lookup for catalog record verification.",
    plan: "Add GET /api/v1/lookup.",
    issueUrl: ISSUE_URL,
  });
  assert.match(body, /Closes #7/);
  const local = buildPullRequestBody({
    team: "team-a",
    humanGoal: "Add GET /api/v1/lookup for catalog record verification.",
    plan: "Add GET /api/v1/lookup.",
    issueUrl: "local://example/shop/issues/abc",
  });
  assert.equal(/Closes #\d+/.test(local), false);
});

test("GitHub delivery writes Closes #issueNumber into the opened pull request body", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "trio-215-pr-body-"));
  const saved = { ...process.env };
  try {
    const remotes = join(scratch, "remotes");
    const remote = join(remotes, "example/shop.git");
    mkdirSync(join(scratch, "seed"), { recursive: true });
    git(join(scratch, "seed"), "init", "-b", "main");
    writeFileSync(join(scratch, "seed", "README.md"), "shop\n");
    writeFileSync(join(scratch, "seed", "Dockerfile"), "FROM scratch\nUSER 65534\nHEALTHCHECK CMD true\nCMD [\"true\"]\n");
    writeFileSync(join(scratch, "seed", "package.json"), `${JSON.stringify({ scripts: { test: "node --test" } })}\n`);
    mkdirSync(join(scratch, "seed", "tests"), { recursive: true });
    writeFileSync(join(scratch, "seed", "tests", "app.test.ts"), "export {};\n");
    git(join(scratch, "seed"), "add", ".");
    git(join(scratch, "seed"), "commit", "-m", "seed");
    git(scratch, "clone", "--bare", join(scratch, "seed"), remote);
    const bin = join(scratch, "bin");
    mkdirSync(bin);
    const bodyFile = join(scratch, "pr-body.txt");
    writeFileSync(
      join(bin, "gh"),
      `#!/bin/sh
if [ "$1 $2" = "issue create" ]; then echo https://github.com/example/shop/issues/7; exit 0; fi
if [ "$1 $2" = "issue list" ]; then echo '[]'; exit 0; fi
if [ "$1 $2" = "pr create" ]; then
  while [ "$#" -gt 0 ]; do
    if [ "$1" = "--body" ]; then
      printf '%s' "$2" > "${bodyFile}"
      shift 2
      continue
    fi
    shift
  done
  echo https://github.com/example/shop/pull/12
  exit 0
fi
exit 1
`,
    );
    chmodSync(join(bin, "gh"), 0o755);
    Object.assign(process.env, {
      PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
      GITHUB_TOKEN: "stand-in",
      TRIO_DELIVERY_MODE: "github",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: `url.file://${remotes}/.insteadOf`,
      GIT_CONFIG_VALUE_0: "https://github.com/",
    });
    const result = await runEngineer({
      team: "team-a",
      title: "Add GET /api/v1/lookup for catalog record verification.",
      humanGoal: "Add GET /api/v1/lookup for catalog record verification.",
      plan: "Add GET /api/v1/lookup for catalog record verification.",
      repos: [{ name: "shop", repo: "example/shop", defaultBranch: "main" }],
      teamDir: join(scratch, "data/teams/team-a"),
    });
    assert.equal(result.pullUrl, PULL_URL);
    assert.equal(result.issueUrl, ISSUE_URL);
    assert.match(readFileSync(bodyFile, "utf8"), /Closes #7/);
  } finally {
    restoreEnv(saved);
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("GitHub merge-deploy squash-merges the pull request and records the merge SHA", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "trio-215-merge-ok-"));
  const store = openTeamStore({ team: "team-a", dataDir });
  const saved = { ...process.env };
  const originalFetch = globalThis.fetch;
  const calls: { url: string; method: string; body: string; authorization: string }[] = [];
  try {
    process.env.TRIO_DELIVERY_MODE = "github";
    process.env.GITHUB_TOKEN = "stand-in";
    globalThis.fetch = (async (input, init) => {
      const headers = new Headers(init?.headers);
      calls.push({
        url: String(input),
        method: String(init?.method ?? "GET"),
        body: String(init?.body ?? ""),
        authorization: headers.get("authorization") ?? "",
      });
      return new Response(JSON.stringify({ sha: MERGE_SHA, merged: true, message: "Pull Request successfully merged" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    const cardId = seedDeploy(store, PULL_URL);
    const ctx = {
      team: "team-a",
      store,
      dataDir,
      targetRepos: [{ name: "shop", repo: "example/shop", defaultBranch: "main" }],
    };
    await handleSelect(ctx, "chief-of-staff", { cardId, optionIds: ["merge-deploy"] });
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.method, "PUT");
    assert.equal(calls[0]?.url, "https://api.github.com/repos/example/shop/pulls/12/merge");
    assert.match(calls[0]?.authorization ?? "", /stand-in/);
    const payload = JSON.parse(calls[0]?.body ?? "{}") as { merge_method?: string; commit_title?: string };
    assert.equal(payload.merge_method, "squash");
    assert.equal(typeof payload.commit_title, "string");
    const task = store.listTasks().find((item) => item.id === "task-merge-1");
    assert.equal(task?.status, "deployed");
    const reply = lastAssistant(store);
    assert.match(reply?.text ?? "", /Merged to main/);
    assert.equal((reply?.text ?? "").includes("The change is live"), false);
    assert.match(reply?.text ?? "", /https:\/\/github\.com\/example\/shop\/pull\/12/);
    assert.match(reply?.text ?? "", new RegExp(MERGE_SHA.slice(0, 12)));
    const completion = reply?.blocks.find((block) => block.kind === "completion")?.payload as
      | { mergeSha?: string; pullUrl?: string }
      | undefined;
    assert.equal(completion?.mergeSha, MERGE_SHA);
    assert.equal(completion?.pullUrl, PULL_URL);
  } finally {
    globalThis.fetch = originalFetch;
    restoreEnv(saved);
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("GitHub merge failure keeps the task unmerged and reports the GitHub error", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "trio-215-merge-fail-"));
  const store = openTeamStore({ team: "team-a", dataDir });
  const saved = { ...process.env };
  const originalFetch = globalThis.fetch;
  try {
    process.env.TRIO_DELIVERY_MODE = "github";
    process.env.GITHUB_TOKEN = "stand-in";
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ message: "Pull Request is not mergeable", documentation_url: "https://docs.github.com/rest/pulls/pulls#merge-a-pull-request" }), {
        status: 405,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;
    const cardId = seedDeploy(store, PULL_URL);
    const ctx = {
      team: "team-a",
      store,
      dataDir,
      targetRepos: [{ name: "shop", repo: "example/shop", defaultBranch: "main" }],
    };
    await handleSelect(ctx, "chief-of-staff", { cardId, optionIds: ["merge-deploy"] });
    const task = store.listTasks().find((item) => item.id === "task-merge-1");
    assert.notEqual(task?.status, "deployed");
    assert.equal(task?.status, "qa-passed");
    const reply = lastAssistant(store);
    assert.equal((reply?.text ?? "").includes("The change is live."), false);
    assert.match(reply?.text ?? "", /Pull Request is not mergeable/);
    assert.equal(reply?.blocks.some((block) => block.kind === "completion"), false);
  } finally {
    globalThis.fetch = originalFetch;
    restoreEnv(saved);
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("local merge-deploy still marks the task deployed without calling GitHub", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "trio-215-merge-local-"));
  const store = openTeamStore({ team: "team-a", dataDir });
  const saved = { ...process.env };
  const originalFetch = globalThis.fetch;
  let fetches = 0;
  try {
    process.env.TRIO_DELIVERY_MODE = "local";
    globalThis.fetch = (async () => {
      fetches += 1;
      throw new Error("local merge must not call GitHub");
    }) as typeof fetch;
    const cardId = seedDeploy(store, "local://example/shop/pull/abc");
    const ctx = {
      team: "team-a",
      store,
      dataDir,
      targetRepos: [{ name: "shop", repo: "example/shop", defaultBranch: "main" }],
    };
    await handleSelect(ctx, "chief-of-staff", { cardId, optionIds: ["merge-deploy"] });
    assert.equal(fetches, 0);
    assert.equal(store.listTasks().find((item) => item.id === "task-merge-1")?.status, "deployed");
    assert.equal(lastAssistant(store)?.text, "Merged to main.");
  } finally {
    globalThis.fetch = originalFetch;
    restoreEnv(saved);
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
