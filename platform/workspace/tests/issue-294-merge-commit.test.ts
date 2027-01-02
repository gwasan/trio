import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { openTeamStore } from "../../team-store/src/index.ts";
import { deployCard } from "../src/cards.ts";
import { handleSelect } from "../src/engine.ts";

const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...Buffer.alloc(120, 1)]);
const webm = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, ...Buffer.alloc(120, 2)]);
const zip = Buffer.from([0x50, 0x4b, 0x03, 0x04, ...Buffer.alloc(120, 3)]);
const criterion = "The lookup route returns the record";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=seed", "-c", "user.email=seed@localhost", ...args], { cwd, encoding: "utf8" }).trim();
}

test("merge is refused when the product checkout moved past the commit the proof recorded", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "trio-merge-proof-commit-"));
  const store = openTeamStore({ team: "team-a", dataDir });
  const saved = { ...process.env };
  const originalFetch = globalThis.fetch;
  let merges = 0;
  try {
    process.env.TRIO_DELIVERY_MODE = "github";
    process.env.GITHUB_TOKEN = "stand-in";
    globalThis.fetch = (async () => {
      merges += 1;
      return new Response(JSON.stringify({ sha: "abcdef1234567890abcdef1234567890abcdef12", merged: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    const teamDir = dirname(store.file);
    const checkout = join(teamDir, "checkout", "example__shop");
    mkdirSync(checkout, { recursive: true });
    git(checkout, "init", "-q");
    writeFileSync(join(checkout, "page.txt"), "first\n");
    git(checkout, "add", ".");
    git(checkout, "commit", "-q", "-m", "first");
    const proven = git(checkout, "rev-parse", "HEAD");

    const taskId = "task-merge-proof";
    store.upsertTask({
      id: taskId,
      title: "Add lookup",
      status: "qa-passed",
      issueUrl: "https://github.com/example/shop/issues/7",
      pullUrl: "https://github.com/example/shop/pull/12",
      qaVerdict: "pass",
      qaEvidence: "[]",
    });
    const card = deployCard("deploy-merge-proof", taskId);
    store.appendMessage({
      bot: "chief-of-staff",
      role: "assistant",
      text: "Quality Assurance passed. Choose whether to merge and deploy.",
      blocks: [{ kind: "option-card", payload: card }],
    });
    const proofDir = join(teamDir, "proof", proven);
    mkdirSync(proofDir, { recursive: true });
    writeFileSync(join(proofDir, "journey.webm"), webm);
    writeFileSync(join(proofDir, "ac1-desktop.png"), png);
    writeFileSync(join(proofDir, "ac1-390.png"), png);
    writeFileSync(join(proofDir, "ac1-trace.zip"), zip);
    writeFileSync(
      join(proofDir, "manifest.json"),
      JSON.stringify({
        commit: proven,
        commits: { "example/shop": proven },
        criteria: [criterion],
        recording: "journey.webm",
        shots: [{ criterion, journey: "tests/lookup.spec.ts", passed: true, desktop: "ac1-desktop.png", mobile: "ac1-390.png", trace: "ac1-trace.zip" }],
        files: {},
      }),
    );
    writeFileSync(join(teamDir, "proof", "task-" + taskId + ".json"), JSON.stringify({ commit: proven, criteria: [criterion] }));

    writeFileSync(join(checkout, "page.txt"), "second\n");
    git(checkout, "commit", "-q", "-am", "second");

    const ctx = {
      team: "team-a",
      store,
      dataDir,
      targetRepos: [{ name: "shop", repo: "example/shop", defaultBranch: "main" }],
    };
    await handleSelect(ctx, "chief-of-staff", { cardId: card.id, optionIds: ["merge-deploy"] });
    assert.equal(merges, 0);
    const task = store.listTasks().find((item) => item.id === taskId);
    assert.notEqual(task?.status, "deployed");
    const reply = store.listMessages("chief-of-staff").filter((message) => message.role === "assistant").at(-1);
    assert.match(reply?.text ?? "", /being merged/);
  } finally {
    globalThis.fetch = originalFetch;
    for (const key of Object.keys(process.env)) {
      if (!(key in saved)) delete process.env[key];
    }
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
