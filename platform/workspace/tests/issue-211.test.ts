import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import type { ModelProvider } from "../../model-provider/src/index.ts";
import { openTeamStore } from "../../team-store/src/index.ts";
import { featureRequirementTurns, githubIssueTitle, isConversationalTurn } from "../src/delivery.ts";
import { handleChat, handleSelect } from "../src/engine.ts";
import { generateProduct, runTests } from "../src/generate.ts";
import { mermaidClientSource } from "../src/mermaid-bundle.ts";
import { productCheckEnv } from "../src/product-gate.ts";
import { optionCardSchema } from "../src/schema.ts";
import { workspaceClientMarkdown } from "../src/ui/client-markdown.ts";
import { workspaceClientMemory } from "../src/ui/client-memory.ts";
import { workspaceStyles } from "../src/ui/styles.ts";
import "./fixture-browser-checkers.ts";

process.env.TRIO_DELIVERY_MODE = "local";

const TURN_1 =
  "Add GET /api/v1/lookup?q= for catalog search across sample organizations, and keep the query parameter named q.";
const TURN_2 = "Thanks, that sounds right. Please open the GitHub issue and put together a grounded plan.";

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

function lastCard(store: ReturnType<typeof openTeamStore>) {
  return optionCardSchema.parse(
    store
      .listMessages("chief-of-staff")
      .flatMap((message) => message.blocks)
      .filter((block) => block.kind === "option-card")
      .at(-1)?.payload,
  );
}

test("productCheckEnv strips portal PORT and HOST from product child processes", () => {
  const env = productCheckEnv({
    PORT: "8080",
    HOST: "0.0.0.0",
    PATH: "/usr/bin",
    NODE_TEST_CONTEXT: "child",
  });
  assert.equal(env.PORT, undefined);
  assert.equal(env.HOST, undefined);
  assert.equal(env.PATH, "/usr/bin");
  assert.equal(env.NODE_TEST_CONTEXT, undefined);
});

test("runTests does not inherit PORT or HOST from the portal process", () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-211-env-"));
  const saved = { ...process.env };
  try {
    writeFileSync(
      join(checkout, "package.json"),
      `${JSON.stringify({
        name: "probe-app",
        scripts: {
          test: "node -e \"if (process.env.PORT || process.env.HOST) process.exit(2); console.log('port-stripped')\"",
        },
      })}\n`,
    );
    process.env.PORT = "8080";
    process.env.HOST = "0.0.0.0";
    const result = runTests(checkout, "npm test");
    assert.equal(result.ok, true, result.out);
    assert.match(result.out, /port-stripped/);
  } finally {
    restoreEnv(saved);
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("githubIssueTitle skips conversational acknowledgements and uses the plan", () => {
  const plan = [
    "Title: Add GET /api/v1/lookup search",
    "Summary: Search catalog records by the q query parameter.",
    "Acceptance:",
    "- GET /api/v1/lookup?q= returns matching contacts.",
  ].join("\n");
  const fillers = [
    TURN_2,
    "Sounds good.",
    "Great, let's proceed.",
    "Thanks, that sounds right.",
    "Okay. Please open the GitHub issue.",
  ];
  for (const goal of fillers) {
    const title = githubIssueTitle(goal, plan);
    assert.equal(title.length <= 80, true);
    assert.equal(/that sounds right|sounds good|let's proceed/i.test(title), false);
    assert.match(title, /lookup/i);
    assert.notEqual(title, "that sounds right");
  }
  assert.equal(isConversationalTurn(TURN_2), true);
  assert.equal(isConversationalTurn(TURN_1), false);
  const untitled = githubIssueTitle(TURN_2, "");
  assert.equal(untitled, "Approved plan");
  const fromAcceptance = githubIssueTitle(
    TURN_2,
    ["Human goal: Thanks, that sounds right.", "Chief of Staff plan:", "Work in server.js.", "Acceptance:", "- GET /api/v1/lookup?q= returns matching contacts."].join(
      "\n",
    ),
  );
  assert.match(fromAcceptance, /lookup/i);
  assert.equal(fromAcceptance.length <= 80, true);
});

test("engineer prompt includes the approved plan and recent feature-requirement turns", async () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-211-prompt-"));
  const prompts: string[] = [];
  try {
    writeFileSync(join(checkout, "README.md"), "lookup\n");
    await generateProduct({
      checkout,
      team: "team-a",
      title: TURN_2,
      plan: "Human goal: " + TURN_1 + "\nChief of Staff plan:\nAdd GET /api/v1/lookup?q= with seeded provider contacts.",
      requirements: featureRequirementTurns([TURN_1, TURN_2]),
      provider: {
        id: "openai-compatible",
        modelId: "stub-engineer",
        async complete(request) {
          prompts.push(request.message);
          return "not-a-manifest";
        },
      },
    });
    const prompt = prompts[0] ?? "";
    assert.match(prompt, /Approved plan:/);
    assert.match(prompt, /Recent feature requirements:/);
    assert.match(prompt, /GET \/api\/v1\/lookup\?q=/);
    assert.match(prompt, /query parameter named q/);
    assert.equal(prompt.includes(TURN_1), true);
    assert.match(prompt, /exact routes, query parameter names, and domain data/);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("approving after a conversational turn still grounds the Engineer prompt in Turn 1", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "trio-211-chat-"));
  const checkout = mkdtempSync(join(tmpdir(), "trio-211-chat-repo-"));
  const store = openTeamStore({ team: "team-a", dataDir });
  const prompts: string[] = [];
  try {
    mkdirSync(checkout, { recursive: true });
    writeFileSync(join(checkout, "README.md"), "lookup\n");
    writeFileSync(
      join(checkout, "package.json"),
      `${JSON.stringify({ name: "lookup", scripts: { test: "node --test", start: "node server.js" } }, null, 2)}\n`,
    );
    git(checkout, "init", "-b", "main");
    git(checkout, "add", ".");
    git(checkout, "commit", "-m", "seed");
    const chatProvider: ModelProvider = {
      id: "openai-compatible",
      modelId: "stub-chat",
      async complete() {
        return JSON.stringify({
          reply: "I drafted a grounded lookup plan.",
          options: [
            { id: "approve-build", label: "Approve and build", detail: "Build the lookup endpoint." },
            { id: "adjust-scope", label: "Adjust scope", detail: "Keep chatting." },
            { id: "hold", label: "Hold for now", detail: "Save the plan." },
          ],
        });
      },
    };
    const engineerProvider: ModelProvider = {
      id: "openai-compatible",
      modelId: "stub-engineer",
      async complete(request) {
        prompts.push(request.message);
        return "not-a-manifest";
      },
    };
    const ctx = {
      team: "team-a",
      store,
      dataDir,
      targetRoot: checkout,
      teams: ["team-a"],
      targetRepos: [{ name: "api", repo: "example/api", defaultBranch: "main" }],
      provider: chatProvider,
      engineerProvider,
    };
    await handleChat(ctx, "chief-of-staff", TURN_1);
    await handleChat(ctx, "chief-of-staff", TURN_2);
    const planMessage = store.listMessages("chief-of-staff").filter((message) => message.role === "assistant").at(-1);
    const plan = planMessage?.blocks.find((block) => block.kind === "plan")?.payload as
      | { humanGoal?: string; engineeringBrief?: string; request?: string }
      | undefined;
    assert.match(String(plan?.humanGoal ?? plan?.request ?? ""), /GET \/api\/v1\/lookup\?q=/);
    assert.equal(String(plan?.humanGoal ?? "").includes("that sounds right"), false);
    const card = lastCard(store);
    assert.equal(card.purpose, "plan");
    await handleSelect(ctx, "chief-of-staff", { cardId: card.id, optionIds: ["approve-build"] });
    const prompt = prompts[0] ?? "";
    assert.equal(prompt === "", false);
    assert.match(prompt, /GET \/api\/v1\/lookup\?q=/);
    assert.match(prompt, /query parameter named q/);
    assert.match(prompt, /Approved plan:|Recent feature requirements:|Feature brief:/);
  } finally {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("Mermaid nodes keep generous padding and the memory graph keeps mobile top padding", async () => {
  const mermaid = await mermaidClientSource();
  assert.match(mermaid, /padding:\s*28/);
  assert.match(mermaid, /wrappingWidth:\s*240/);
  assert.equal(/padding:\s*12/.test(mermaid), false);
  const markdown = workspaceClientMarkdown();
  assert.match(markdown, /function fitMermaidNodes/);
  assert.match(markdown, /padX = 22/);
  const memory = workspaceClientMemory();
  assert.match(memory, /const topPad = window\.innerWidth < 768 \? 16 : 12/);
  assert.match(memory, /viewBox", "0 " \+ String\(-topPad\)/);
  assert.match(memory, /const viewH = height \+ topPad/);
  assert.match(memory, /Math\.round\(viewH \* zoom\)/);
  const styles = workspaceStyles();
  assert.match(styles, /\.memory-graph \{[^}]*padding: 1\.05rem/);
  assert.match(styles, /\.memory-graph \{ padding-top: 1\.2rem; \}/);
  assert.match(styles, /\.mermaid-block \{ padding: 0\.85rem; background: #fff; overflow: visible; \}/);
});

test("@a2a-js/sdk stays pinned at ^0.3.14", () => {
  const manifest = JSON.parse(
    readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../agent-runtime/package.json"), "utf8"),
  ) as { dependencies?: Record<string, string> };
  assert.equal(manifest.dependencies?.["@a2a-js/sdk"], "^0.3.14");
});
