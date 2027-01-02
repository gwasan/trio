import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";

import type { ModelProvider } from "../../model-provider/src/index.ts";
import { openTeamStore } from "../../team-store/src/index.ts";
import { openWorkspaceMemory } from "../../team-store/src/workspace-memory.ts";
import { CHARTER_SLOTS, ensureCharterPlaceholders, writeCharterSlot } from "../src/charter.ts";
import { buildPullRequestBody, runEngineer } from "../src/delivery.ts";
import { handleChat, handleSelect, snapshot } from "../src/engine.ts";
import { generateProduct } from "../src/generate.ts";
import { draftEngineeringBrief } from "../src/planning.ts";
import { productCharterProblems } from "../src/product-gate.ts";
import { indexRepository } from "../src/repo-index.ts";
import { optionCardSchema } from "../src/schema.ts";
import "./fixture-browser-checkers.ts";

process.env.TRIO_BUILDER_DRIVER = "tool-loop";

process.env.TRIO_DELIVERY_MODE = "local";

function git(cwd: string, ...args: string[]): string {
  const identity = ["-c", "user.name=seed", "-c", "user.email=seed@localhost"];
  return execFileSync("git", [...identity, ...args], { cwd, encoding: "utf8" }).trim();
}

function writeCheckoutFile(root: string, relativePath: string, content: string): void {
  const path = join(root, relativePath);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content);
}

function seedLookupCheckout(root: string): void {
  writeCheckoutFile(
    root,
    "package.json",
    `${JSON.stringify({ name: "lookup-app", workspaces: ["packages/contacts"], scripts: { test: "node --test tests/lookup.test.js", start: "node server.js" }, devDependencies: { "@playwright/test": "1.66.0", "@axe-core/playwright": "4.14.1" } }, null, 2)}\n`,
  );
  writeCheckoutFile(root, "packages/contacts/package.json", `${JSON.stringify({ name: "@lookup/contacts" }, null, 2)}\n`);
  writeCheckoutFile(root, "packages/contacts/index.js", "module.exports = { lookup() { return null; } };\n");
  writeCheckoutFile(
    root,
    "server.js",
    `const { createServer } = require("node:http");
function start() {
  const port = Number(process.env.PORT || 0);
  createServer((req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "ok" }));
      return;
    }
    if (req.url === "/lookup") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ matches: [] }));
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<!doctype html><html lang='en'><head><meta name='viewport' content='width=device-width, initial-scale=1'><title>Lookup</title></head><body><main><h1>Lookup</h1></main></body></html>");
  }).listen(port, "0.0.0.0");
}
if (require.main === module) start();
module.exports = { start };
`,
  );
  writeCheckoutFile(root, "public/index.html", "<!doctype html><html lang=\"en\"><head><meta name=\"viewport\" content=\"width=device-width, initial-scale=1\"><title>Lookup</title></head><body><main><h1>Lookup</h1><form id=\"lookup-form\"><label for=\"q\">Query</label><input id=\"q\" name=\"q\"></form></main></body></html>\n");
  writeCheckoutFile(root, "public/style.css", "body { color: #123456; }\n");
  writeCheckoutFile(
    root,
    "tests/lookup.test.js",
    `const assert = require("node:assert/strict");
const { test } = require("node:test");
test("lookup route exists", () => {
  assert.equal("/lookup".startsWith("/"), true);
});
`,
  );
  writeCheckoutFile(root, "Dockerfile", "FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nUSER node\nHEALTHCHECK CMD true\nCMD [\"node\", \"server.js\"]\n");
  writeCheckoutFile(root, "schemas/contact.schema.json", `${JSON.stringify({ title: "Contact", type: "object" })}\n`);
}

function planPayload(store: ReturnType<typeof openTeamStore>): {
  request?: string;
  humanGoal?: string;
  engineeringBrief?: string;
  files?: string[];
  criteria?: string[];
} {
  const block = store
    .listMessages("chief-of-staff")
    .flatMap((message) => message.blocks)
    .find((item) => item.kind === "plan");
  return (block?.payload ?? {}) as {
    request?: string;
    humanGoal?: string;
    engineeringBrief?: string;
    files?: string[];
    criteria?: string[];
  };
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

const passingServer = `const { createServer } = require("node:http");
function start() {
  const port = Number(process.env.PORT || 0);
  createServer((req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "ok" }));
      return;
    }
    if (req.url === "/favicon.ico") {
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<!doctype html><html lang='en'><head><meta name='viewport' content='width=device-width, initial-scale=1'><title>Lookup</title></head><body><main><form id='search'><label for='q'>Query</label><input id='q' name='q'><button type='submit'>Search</button></form><p id='feedback'></p></main></body></html>");
  }).listen(port, "0.0.0.0");
}
if (require.main === module) start();
module.exports = { start };
`;

function engineerManifest(files: { path: string; content: string }[], summary: string): string {
  return JSON.stringify({
    files,
    summary,
    testCommand: "npm test",
    dockerfilePath: "Dockerfile",
  });
}

function lookupAppFiles(extra: { path: string; content: string }[] = []): { path: string; content: string }[] {
  return [
    {
      path: "package.json",
      content: `${JSON.stringify({ scripts: { test: "node --test tests/lookup.test.js", start: "node server.js" }, devDependencies: { "@playwright/test": "1.66.0", "@axe-core/playwright": "4.14.1" } }, null, 2)}\n`,
    },
    { path: "server.js", content: passingServer },
    {
      path: "tests/lookup.test.js",
      content: `const assert = require("node:assert/strict");
const { test } = require("node:test");
test("health payload is ok", () => {
  assert.equal(JSON.stringify({ status: "ok" }), '{"status":"ok"}');
});
`,
    },
    { path: "Dockerfile", content: 'FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nUSER node\nHEALTHCHECK CMD true\nCMD ["node", "server.js"]\n' },
    { path: "public/index.html", content: '<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width, initial-scale=1"><title>Lookup</title></head><body><main><form id="search"><label for="q">Query</label><input id="q" name="q"><button type="submit">Search</button></form><p id="feedback"></p></main></body></html>\n' },
    ...extra,
  ];
}

test("plain-language prompt makes the Chief of Staff discover real repo files and write a grounded brief", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "trio-178-plan-"));
  const checkout = mkdtempSync(join(tmpdir(), "trio-178-repo-"));
  const store = openTeamStore({ team: "team-a", dataDir });
  try {
    seedLookupCheckout(checkout);
    const index = indexRepository(checkout);
    assert.equal(index.files.includes("server.js"), true);
    assert.equal(index.routes.some((route) => route.includes("/lookup")), true);
    assert.equal(index.tests.includes("tests/lookup.test.js"), true);
    assert.equal(index.packages.includes("@lookup/contacts"), true);

    const human = "Add a phone-number lookup search box with instant feedback";
    assert.equal(/server\.js|\/lookup|tests\/lookup/.test(human), false);
    const brief = draftEngineeringBrief({
      request: human,
      index,
      memory: [{ type: "ProductCharter", title: "Product name", content: "Northwind Catalog" }],
    });
    assert.equal(brief.humanGoal, human);
    assert.equal(brief.briefText.includes(human), true);
    assert.equal(brief.briefText === human, false);
    assert.equal(brief.files.some((file) => file === "server.js" || file === "public/index.html"), true);
    assert.match(brief.briefText, /server\.js|public\/index\.html|\/lookup/);
    assert.equal(brief.criteria.length > 0, true);

    const ctx = {
      team: "team-a",
      store,
      dataDir,
      targetRoot: checkout,
      teams: ["team-a"],
      targetRepos: [{ name: "shop", repo: "example/shop", defaultBranch: "main" }],
    };
    await handleChat(ctx, "chief-of-staff", human);
    const plan = planPayload(store);
    assert.equal(plan.humanGoal ?? plan.request, human);
    assert.equal((plan.engineeringBrief ?? "").includes("server.js") || (plan.files ?? []).includes("server.js"), true);
    assert.equal((plan.engineeringBrief ?? "") === human, false);
    const card = lastCard(store);
    assert.equal(card.purpose, "plan");
    assert.equal(String(card.context?.request ?? ""), human);
    assert.match(String(card.context?.engineeringBrief ?? plan.engineeringBrief ?? ""), /server\.js|\/lookup|public\/index\.html/);
  } finally {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("pull request body separates the human goal, Chief of Staff plan, engineer summary, and verification", () => {
  const body = buildPullRequestBody({
    team: "team-a",
    humanGoal: "Add a phone-number lookup search box with instant feedback",
    plan: "Extend server.js and public/index.html so GET /lookup can search by phone number.",
    engineerSummary: "Added a search form and lookup route.",
    files: ["server.js", "public/index.html"],
    testOutput: "ok 1 lookup",
    issueUrl: "https://github.com/example/shop/issues/9",
    checks: [{ name: "generated-tests", ok: true, detail: "Automated tests passed." }],
  });
  assert.match(body, /Human goal/);
  assert.match(body, /Add a phone-number lookup search box with instant feedback/);
  assert.match(body, /Chief of Staff plan/);
  assert.match(body, /Extend server\.js and public\/index\.html/);
  assert.match(body, /Engineer summary/);
  assert.match(body, /Added a search form and lookup route/);
  assert.match(body, /Verification/);
  assert.match(body, /Automated tests passed/);
  assert.equal(body.includes("Team team-a delivery for: Add a phone-number lookup search box with instant feedback"), false);
});

test("incremental second task preserves and builds on the first task files", async () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-178-inc-"));
  try {
    seedLookupCheckout(checkout);
    writeCheckoutFile(checkout, "legacy/keep.txt", "kept: true\n");
    const first = await generateProduct({
      checkout,
      team: "team-a",
      title: "Add a phone-number lookup search box with instant feedback",
      provider: {
        id: "openai-compatible",
        modelId: "stub-engineer",
        async complete() {
          return engineerManifest(lookupAppFiles([{ path: "public/search.js", content: "window.lookupSearch = true;\n" }]), "Added the phone-number search box.");
        },
      },
    });
    assert.equal(first.ok, true, first.detail);
    assert.equal(existsSync(join(checkout, "public/search.js")), true);
    assert.equal(readFileSync(join(checkout, "legacy/keep.txt"), "utf8").includes("kept: true"), true);

    const index = indexRepository(checkout);
    assert.equal(index.files.includes("public/search.js"), true);
    const secondBrief = draftEngineeringBrief({
      request: "Show a clear empty-state message when lookup finds nobody",
      index,
      memory: [],
    });
    assert.match(secondBrief.briefText, /public\/search\.js|public\/index\.html|server\.js/);

    const second = await generateProduct({
      checkout,
      team: "team-a",
      title: secondBrief.briefText,
      provider: {
        id: "openai-compatible",
        modelId: "stub-engineer",
        async complete(request) {
          assert.match(request.message, /public\/search\.js|legacy\/keep\.txt|server\.js/);
          return engineerManifest(
            [
              { path: "public/empty.js", content: "window.lookupEmpty = 'No matches';\n" },
              {
                path: "tests/lookup.test.js",
                content: `const assert = require("node:assert/strict");
const { test } = require("node:test");
test("health payload is ok", () => {
  assert.equal(JSON.stringify({ status: "ok" }), '{"status":"ok"}');
});
test("empty state message is set", () => {
  assert.equal("No matches".length > 0, true);
});
`,
              },
            ],
            "Added an empty-state message.",
          );
        },
      },
    });
    assert.equal(second.ok, true, second.detail);
    assert.equal(existsSync(join(checkout, "public/search.js")), true);
    assert.equal(existsSync(join(checkout, "public/empty.js")), true);
    assert.equal(readFileSync(join(checkout, "legacy/keep.txt"), "utf8").includes("kept: true"), true);
    assert.equal(readFileSync(join(checkout, "public/search.js"), "utf8").includes("lookupSearch"), true);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("chat-only charter Q&A writes shared memory, is visible to another team, and supersedes updates", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "trio-178-charter-"));
  const lookupStore = openTeamStore({ team: "team-a", dataDir });
  const ordersStore = openTeamStore({ team: "orders", dataDir });
  const memory = openWorkspaceMemory({ dataDir });
  try {
    ensureCharterPlaceholders(memory, "team-a");
    const lookup = {
      team: "team-a",
      store: lookupStore,
      dataDir,
      memory,
      teams: ["team-a", "orders"],
      targetRepos: [{ name: "shop", repo: "example/shop", defaultBranch: "main" }],
    };
    await handleChat(lookup, "chief-of-staff", "We want to start building.");
    const first = lastCard(lookupStore);
    assert.equal(first.purpose, "charter");
    assert.equal(first.options.length >= 1, true);

    const answers = [
      "Northwind Catalog",
      "Help operators find a verified record quickly",
      "Support operators",
      "lookup, contact, verification",
      "Calm blue interface with high contrast",
      "team-a owns search, orders owns fulfilment",
      "Keep team chats separate and share only written contracts",
    ];
    for (const answer of answers) {
      const card = lastCard(lookupStore);
      if (card.purpose !== "charter") break;
      await handleSelect(lookup, "chief-of-staff", { cardId: card.id, optionIds: [], customText: answer });
    }

    const active = memory.listNodes({ status: "active", pageSize: 100 }).items;
    assert.equal(active.some((node) => node.type === "ProductCharter" && node.content.includes("Northwind Catalog")), true);
    assert.equal(active.some((node) => node.type === "GlossaryTerm" && /lookup|contact|verification/i.test(node.content)), true);

    const orders = {
      team: "orders",
      store: ordersStore,
      dataDir,
      memory,
      teams: ["team-a", "orders"],
      targetRepos: [{ name: "shop", repo: "example/shop", defaultBranch: "main" }],
      provider: {
        id: "openai-compatible" as const,
        modelId: "stub-chat",
        async complete(request: { message: string }) {
          assert.match(request.message, /Northwind Catalog/);
          return JSON.stringify({ reply: "Orders can use the shared product name.", options: [] });
        },
      } satisfies ModelProvider,
    };
    await handleChat(orders, "chief-of-staff", "What is the product name?");
    const ordersSnap = snapshot(orders);
    assert.equal(ordersSnap.workspaceMemory.nodes.some((node) => node.content.includes("Northwind Catalog") && node.status === "active"), true);

    await handleChat(lookup, "chief-of-staff", "Actually our product name is Northwind Directory");
    const renamed = memory.listNodes({ status: "active", type: "ProductCharter", pageSize: 50 }).items;
    assert.equal(renamed.some((node) => node.content.includes("Northwind Directory")), true);
    assert.equal(renamed.some((node) => node.content.includes("Northwind Catalog") && !node.content.includes("Directory")), false);
    const stale = memory.listNodes({ status: "superseded", pageSize: 50 }).items;
    assert.equal(stale.some((node) => node.content.includes("Northwind Catalog")), true);

    await handleChat(lookup, "chief-of-staff", "Change the target audience to Field technicians");
    const audience = memory.listNodes({ status: "active", type: "ProductCharter", pageSize: 50 }).items;
    assert.equal(audience.some((node) => /Field technicians/i.test(node.content)), true);
  } finally {
    memory.close();
    lookupStore.close();
    ordersStore.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("GitHub pull request body includes the grounded Chief of Staff plan", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "trio-178-pr-"));
  const saved = { ...process.env };
  try {
    const remotes = join(scratch, "remotes");
    const remote = join(remotes, "example/shop.git");
    mkdirSync(join(scratch, "seed"), { recursive: true });
    git(join(scratch, "seed"), "init", "-b", "main");
    writeFileSync(join(scratch, "seed", "README.md"), "shop\n");
    git(join(scratch, "seed"), "add", ".");
    git(join(scratch, "seed"), "commit", "-m", "seed");
    git(scratch, "clone", "--bare", join(scratch, "seed"), remote);
    const bin = join(scratch, "bin");
    mkdirSync(bin, { recursive: true });
    const gh = join(bin, "gh");
    writeFileSync(
      gh,
      `#!/bin/sh
if [ "$1 $2" = "issue create" ]; then echo https://github.com/example/shop/issues/1; exit 0; fi
if [ "$1 $2" = "issue list" ]; then echo '[]'; exit 0; fi
if [ "$1 $2" = "pr create" ]; then
  printf '%s\\n' "$@" > "$0.pr"
  echo https://github.com/example/shop/pull/2
  exit 0
fi
echo https://github.com/example/shop/pull/2
`,
    );
    chmodSync(gh, 0o755);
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
      title: "Extend server.js so phone lookup returns instant feedback.",
      humanGoal: "Add a phone-number lookup search box with instant feedback",
      plan: "Extend server.js and public/index.html so GET /lookup can search by phone number.",
      repos: [{ name: "shop", repo: "example/shop", defaultBranch: "main" }],
      teamDir: join(scratch, "data/teams/team-a"),
      provider: {
        id: "openai-compatible",
        modelId: "stub-engineer",
        async complete() {
          return engineerManifest(lookupAppFiles(), "Added the phone-number search box.");
        },
      },
    });
    assert.equal(result.checks.filter((check) => !check.ok).length, 0, JSON.stringify(result.checks));
    const args = readFileSync(`${gh}.pr`, "utf8");
    assert.match(args, /Human goal/);
    assert.match(args, /Add a phone-number lookup search box with instant feedback/);
    assert.match(args, /Chief of Staff plan/);
    assert.match(args, /Extend server\.js and public\/index\.html/);
    assert.match(args, /Engineer summary/);
    assert.match(args, /Added the phone-number search box/);
  } finally {
    process.env = saved;
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("Ask me later defers the charter slot and lets a feature request produce a grounded plan", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "trio-178-defer-"));
  const checkout = mkdtempSync(join(tmpdir(), "trio-178-defer-repo-"));
  const store = openTeamStore({ team: "team-a", dataDir });
  const memory = openWorkspaceMemory({ dataDir });
  try {
    seedLookupCheckout(checkout);
    ensureCharterPlaceholders(memory, "team-a");
    const ctx = {
      team: "team-a",
      store,
      dataDir,
      memory,
      targetRoot: checkout,
      teams: ["team-a"],
      targetRepos: [{ name: "shop", repo: "example/shop", defaultBranch: "main" }],
    };
    const human = "Add a phone-number lookup search box with instant feedback";
    await handleChat(ctx, "chief-of-staff", human);
    const asked = lastCard(store);
    assert.equal(asked.purpose, "charter");
    assert.equal(asked.options.some((option) => option.id === "skip-slot"), true);
    await handleSelect(ctx, "chief-of-staff", { cardId: asked.id, optionIds: ["skip-slot"] });
    const plan = planPayload(store);
    assert.equal(plan.humanGoal ?? plan.request, human);
    assert.equal((plan.engineeringBrief ?? "").includes("server.js") || (plan.files ?? []).includes("server.js"), true);
    const card = lastCard(store);
    assert.equal(card.purpose, "plan");
    const product = memory.listNodes({ status: "active", pageSize: 50 }).items.find((node) => node.nodeKey === "charter:product-name");
    assert.equal(product?.content, "deferred");
    await handleChat(ctx, "chief-of-staff", "Add a clear empty-state message when lookup finds nobody");
    const next = lastCard(store);
    assert.equal(next.purpose, "plan");
    assert.match(String(next.context?.request ?? ""), /empty-state/);

    const skipDir = mkdtempSync(join(tmpdir(), "trio-178-skip-"));
    const skipStore = openTeamStore({ team: "team-a", dataDir: skipDir });
    const skipMemory = openWorkspaceMemory({ dataDir: skipDir });
    try {
      ensureCharterPlaceholders(skipMemory, "team-a");
      const skipCtx = {
        team: "team-a",
        store: skipStore,
        dataDir: skipDir,
        memory: skipMemory,
        targetRoot: checkout,
        teams: ["team-a"],
        targetRepos: [{ name: "shop", repo: "example/shop", defaultBranch: "main" }],
      };
      await handleChat(skipCtx, "chief-of-staff", human);
      const skipCard = lastCard(skipStore);
      assert.equal(skipCard.purpose, "charter");
      await handleSelect(skipCtx, "chief-of-staff", { cardId: skipCard.id, optionIds: [], skip: true });
      assert.equal(lastCard(skipStore).purpose, "plan");
    } finally {
      skipMemory.close();
      skipStore.close();
      rmSync(skipDir, { recursive: true, force: true });
    }
  } finally {
    memory.close();
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("a plain chat reply resolves the pending charter slot", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "trio-178-plain-"));
  const store = openTeamStore({ team: "team-a", dataDir });
  const memory = openWorkspaceMemory({ dataDir });
  try {
    ensureCharterPlaceholders(memory, "team-a");
    const ctx = {
      team: "team-a",
      store,
      dataDir,
      memory,
      teams: ["team-a"],
      targetRepos: [{ name: "shop", repo: "example/shop", defaultBranch: "main" }],
    };
    await handleChat(ctx, "chief-of-staff", "We want to start building.");
    const asked = lastCard(store);
    assert.equal(asked.purpose, "charter");
    assert.equal(String(asked.context?.slot ?? ""), "charter:product-name");
    await handleChat(ctx, "chief-of-staff", "Northwind Catalog");
    const product = memory.listNodes({ status: "active", pageSize: 50 }).items.find((node) => node.nodeKey === "charter:product-name");
    assert.equal(product?.content, "Northwind Catalog");
    const next = lastCard(store);
    assert.equal(next.purpose, "charter");
    assert.notEqual(String(next.context?.slot ?? ""), "charter:product-name");
  } finally {
    memory.close();
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("scaffolding, the Engineer prompt, and the product gate consume resolved charter slots", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "trio-178-wire-"));
  const checkout = mkdtempSync(join(tmpdir(), "trio-178-wire-repo-"));
  const generic = mkdtempSync(join(tmpdir(), "trio-178-generic-"));
  const memory = openWorkspaceMemory({ dataDir });
  try {
    seedLookupCheckout(checkout);
    seedLookupCheckout(generic);
    for (const slot of CHARTER_SLOTS) {
      const content =
        slot.nodeKey === "charter:product-name"
          ? "Northwind Catalog"
          : slot.nodeKey === "glossary:core"
            ? "lookup, contact, verification"
            : slot.nodeKey === "rule:team-boundaries"
              ? "Keep team chats separate and share only written contracts"
              : `${slot.title} is set`;
      writeCharterSlot(memory, { team: "team-a", slot, content, sourceRef: "chat:lookup" });
    }
    writeCheckoutFile(checkout, "public/index.html", "<!doctype html><html lang=\"en\"><head><meta name=\"viewport\" content=\"width=device-width, initial-scale=1\"><title>Lookup</title></head><body><main><h1>Lookup</h1></main></body></html>\n");
    writeCheckoutFile(checkout, ".trio/charter.json", `${JSON.stringify({ slots: [{ type: "ProductCharter", title: "Product name", content: "Northwind Catalog" }] }, null, 2)}\n`);
    assert.equal(productCharterProblems(checkout).some((problem) => /Northwind Catalog/.test(problem)), true);
    assert.deepEqual(productCharterProblems(generic), []);

    const namedFiles = lookupAppFiles().map((file) =>
      file.path === "public/index.html"
        ? {
            path: file.path,
            content: file.content.replace("<title>Lookup</title>", "<title>Northwind Catalog</title>").replace("<h1>Lookup</h1>", "<h1>Northwind Catalog</h1>"),
          }
        : file.path === "server.js"
          ? {
              path: file.path,
              content: file.content.replace("<title>Lookup</title>", "<title>Northwind Catalog</title>").replace("<h1>Lookup</h1>", "<h1>Northwind Catalog</h1>"),
            }
          : file,
    );
    const built = await generateProduct({
      checkout,
      team: "team-a",
      title: "Add a phone-number lookup search box with instant feedback",
      dataDir,
      provider: {
        id: "openai-compatible",
        modelId: "stub-engineer",
        async complete(request) {
          assert.match(request.message, /Resolved workspace charter/);
          assert.match(request.message, /Northwind Catalog/);
          assert.match(request.message, /lookup, contact, verification/);
          assert.match(request.message, /Keep team chats separate/);
          return engineerManifest(namedFiles, "Added the phone-number search box.");
        },
      },
    });
    assert.equal(built.ok, true, built.detail);
    assert.equal(existsSync(join(checkout, ".trio/charter.json")), true);
    assert.match(readFileSync(join(checkout, ".trio/charter.json"), "utf8"), /Northwind Catalog/);
    assert.deepEqual(productCharterProblems(checkout), []);

    const genericBuilt = await generateProduct({
      checkout: generic,
      team: "team-a",
      title: "Add a phone-number lookup search box with instant feedback",
      provider: {
        id: "openai-compatible",
        modelId: "stub-engineer",
        async complete(request) {
          assert.equal(request.message.includes("Resolved workspace charter"), false);
          return engineerManifest(lookupAppFiles(), "Added the phone-number search box.");
        },
      },
    });
    assert.equal(genericBuilt.ok, true, genericBuilt.detail);
    assert.equal(existsSync(join(generic, ".trio/charter.json")), false);
  } finally {
    memory.close();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(checkout, { recursive: true, force: true });
    rmSync(generic, { recursive: true, force: true });
  }
});
