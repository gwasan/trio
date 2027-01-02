import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import type { ModelProvider } from "../../model-provider/src/index.ts";
import { openTeamStore } from "../../team-store/src/index.ts";
import { openWorkspaceMemory } from "../../team-store/src/workspace-memory.ts";
import { nestjsAdapter } from "../src/adapters/nestjs.ts";
import { recordApiContracts } from "../src/api-contract.ts";
import { githubIssueTitle, runEngineer } from "../src/delivery.ts";
import { handleChat, handleSelect } from "../src/engine.ts";
import { generateProduct, repairHints } from "../src/generate.ts";
import { checkoutAllowsContractWrites, refreshRepoMemory } from "../src/memory-refresh.ts";
import { draftEngineeringBrief } from "../src/planning.ts";
import { indexRepository } from "../src/repo-index.ts";
import { optionCardSchema } from "../src/schema.ts";
import "./fixture-browser-checkers.ts";

process.env.TRIO_BUILDER_DRIVER = "tool-loop";

process.env.TRIO_DELIVERY_MODE = "local";

const TURN_1 =
  "Add GET /api/v1/lookup?query= for catalog search. Keep the query parameter named query and return id, name, and channel.";
const TURN_2 = "Thanks, that sounds right. Please open the GitHub issue and put together a grounded plan.";
const PLAN_OPTION = "Full stateless lookup with seeded registry";

const passingDockerfile =
  'FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nUSER node\nHEALTHCHECK CMD node -e "fetch(\'http://127.0.0.1:\'+(process.env.PORT||3000)+\'/health\').then((r)=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"\nCMD ["node", "server.js"]\n';

const passingServer = `const { createServer } = require("node:http");
function start() {
  const port = Number(process.env.PORT || 3000);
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
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
    res.end("lookup");
  }).listen(port, "0.0.0.0");
}
if (require.main === module) start();
module.exports = { start };
`;

function git(cwd: string, ...args: string[]): string {
  const identity = ["-c", "user.name=seed", "-c", "user.email=seed@localhost"];
  return execFileSync("git", [...identity, ...args], { cwd, encoding: "utf8" }).trim();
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

function passingManifest(): string {
  return `SUMMARY: Ship a lookup HTTP service with tests.
TEST_COMMAND: npm test
DOCKERFILE_PATH: Dockerfile

<<<FILE: package.json>>>
${JSON.stringify({ scripts: { test: "node --test", start: "node server.js" }, devDependencies: { "@playwright/test": "1.66.0", "@axe-core/playwright": "4.14.1" } }, null, 2)}
<<<END_FILE>>>

<<<FILE: server.js>>>
${passingServer}
<<<END_FILE>>>

<<<FILE: tests/health.test.js>>>
const assert = require("node:assert/strict");
const { test } = require("node:test");
test("health payload is ok", () => {
  assert.equal(JSON.stringify({ status: "ok" }), '{"status":"ok"}');
});
<<<END_FILE>>>

<<<FILE: Dockerfile>>>
${passingDockerfile}
<<<END_FILE>>>
`;
}

test("NestJS engineer instructions match CommonJS node:test conventions", async () => {
  const instructions = nestjsAdapter.engineerInstructions().join("\n");
  assert.match(instructions, /tests\/\*\.test\.js/);
  assert.match(instructions, /require\("node:test"\)/);
  assert.match(instructions, /require\("node:assert\/strict"\)/);
  assert.match(instructions, /before and after/);
  assert.match(instructions, /beforeAll/);
  assert.match(instructions, /afterAll/);
  assert.match(instructions, /app\.listen\(0\)/);
  assert.match(instructions, /Never hardcode port 3000/);
  assert.match(instructions, /\.\.\/dist\/\.\.\./);
  assert.match(instructions, /\.js extension/);

  const checkout = mkdtempSync(join(tmpdir(), "trio-213-nest-prompt-"));
  const prompts: string[] = [];
  try {
    writeFileSync(join(checkout, "nest-cli.json"), `${JSON.stringify({ sourceRoot: "src" })}\n`);
    writeFileSync(
      join(checkout, "package.json"),
      `${JSON.stringify({ dependencies: { "@nestjs/core": "11.1.9" }, scripts: { test: "node --test" } })}\n`,
    );
    mkdirSync(join(checkout, "tests"), { recursive: true });
    writeFileSync(
      join(checkout, "tests/contract.test.js"),
      `const { test } = require("node:test");\ntest("ok", () => {});\n`,
    );
    await generateProduct({
      checkout,
      team: "team-a",
      title: TURN_1,
      stack: "nestjs",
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
    assert.match(prompt, /require\("node:test"\)/);
    assert.match(prompt, /require\("node:assert\/strict"\)/);
    assert.match(prompt, /beforeAll/);
    assert.match(prompt, /app\.listen\(0\)/);
    assert.match(prompt, /\.\.\/dist\/\.\.\./);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("repair hints name node:test hooks, missing modules, and busy ports", () => {
  assert.deepEqual(repairHints("ReferenceError: beforeAll is not defined\n    at node:test"), [
    "Hint: node:test uses before/after; replace Jest beforeAll/afterAll.",
  ]);
  assert.deepEqual(repairHints("Error [ERR_MODULE_NOT_FOUND]: Cannot find module '../dist/app.module'"), [
    "Hint: import compiled files from ../dist/... and add a .js extension when the package is ESM.",
  ]);
  assert.deepEqual(repairHints("Error: listen EADDRINUSE: address already in use 0.0.0.0:3000"), [
    "Hint: bind an ephemeral port with listen(0) or app.listen(0); do not hardcode port 3000.",
  ]);
  assert.deepEqual(repairHints("ordinary assertion failed"), []);
});

test("engineer repair loop appends deterministic hints after node:test hook failures", async () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-213-repair-"));
  const prompts: string[] = [];
  try {
    writeFileSync(join(checkout, "nest-cli.json"), `${JSON.stringify({ sourceRoot: "src" })}\n`);
    await generateProduct({
      checkout,
      team: "team-a",
      title: TURN_1,
      stack: "nestjs",
      provider: {
        id: "openai-compatible",
        modelId: "stub-engineer",
        async complete(request) {
          prompts.push(request.message);
          if (prompts.length === 1) {
            return `SUMMARY: Broken NestJS tests with Jest hooks.
TEST_COMMAND: npm test
DOCKERFILE_PATH: Dockerfile

<<<FILE: package.json>>>
${JSON.stringify({ scripts: { test: "node --test", start: "node server.js" }, devDependencies: { "@playwright/test": "1.66.0", "@axe-core/playwright": "4.14.1" } }, null, 2)}
<<<END_FILE>>>

<<<FILE: server.js>>>
${passingServer}
<<<END_FILE>>>

<<<FILE: tests/health.test.js>>>
const { test } = require("node:test");
beforeAll(() => {});
afterAll(() => {});
test("health", () => {});
<<<END_FILE>>>

<<<FILE: Dockerfile>>>
${passingDockerfile}
<<<END_FILE>>>
`;
          }
          return "not-a-manifest";
        },
      },
    });
    assert.equal(prompts.length >= 2, true);
    assert.match(prompts[1] ?? "", /Hint: node:test uses before\/after; replace Jest beforeAll\/afterAll\./);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("clicking a short plan option keeps Turn 1 contract details in the Engineer prompt", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "trio-213-chat-"));
  const checkout = mkdtempSync(join(tmpdir(), "trio-213-chat-repo-"));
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
            { id: "full-lookup", label: PLAN_OPTION, detail: "Ship the seeded registry lookup." },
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
    const card = lastCard(store);
    assert.equal(card.purpose, "plan");
    assert.equal(card.options.some((option) => option.label === PLAN_OPTION), true);
    await handleSelect(ctx, "chief-of-staff", { cardId: card.id, optionIds: ["full-lookup"] });
    const prompt = prompts[0] ?? "";
    assert.equal(prompt === "", false);
    assert.match(prompt, /GET \/api\/v1\/lookup\?query=/);
    assert.match(prompt, /query parameter named query/);
    assert.match(prompt, /id, name, and channel/);
    assert.match(prompt, /Full stateless lookup with seeded registry/);
    assert.match(prompt, /Recent feature requirements:/);
    assert.equal(prompt.includes(TURN_1), true);
  } finally {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("githubIssueTitle skips boilerplate acceptance lines and uses the human goal", () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-213-title-"));
  try {
    writeFileSync(join(checkout, "README.md"), "lookup\n");
    const brief = draftEngineeringBrief({
      request: TURN_1,
      index: indexRepository(checkout),
    }).briefText;
    const title = githubIssueTitle(TURN_2, brief);
    assert.equal(title.length <= 80, true);
    assert.match(title, /lookup/i);
    assert.equal(/discover the current repository structure/i.test(title), false);
    assert.equal(/inspect the target repository/i.test(title), false);
    assert.equal(/the change fulfills this human goal/i.test(title), false);
    assert.equal(/run the repository/i.test(title), false);
    assert.equal(/keep existing behaviour working/i.test(title), false);
    const fromOption = githubIssueTitle(TURN_2, PLAN_OPTION);
    assert.equal(fromOption, PLAN_OPTION);
    const boilerplateOnly = githubIssueTitle(
      TURN_2,
      [
        "Human goal: Thanks, that sounds right.",
        "Chief of Staff plan:",
        "Inspect the target repository, then implement the requested behaviour without wiping existing work.",
        "Acceptance:",
        "- The change fulfills this human goal: Thanks, that sounds right.",
        "- Discover the current repository structure before editing, then keep existing behaviour working.",
        "- Run the repository's automated tests.",
        "- Keep existing behaviour working.",
      ].join("\n"),
    );
    assert.equal(boilerplateOnly, "Approved plan");
    const recovered = githubIssueTitle(
      TURN_1,
      [
        "Chief of Staff plan:",
        "Inspect the target repository, then implement the requested behaviour without wiping existing work.",
        "Acceptance:",
        "- Discover the current repository structure before editing, then keep existing behaviour working.",
      ].join("\n"),
    );
    assert.match(recovered, /GET \/api\/v1\/lookup\?query=/);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("failed uncommitted engineer runs do not overwrite shared ApiContract memory", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "trio-213-mem-"));
  const checkout = mkdtempSync(join(tmpdir(), "trio-213-mem-repo-"));
  const memory = openWorkspaceMemory({ dataDir });
  try {
    mkdirSync(join(checkout, "src"), { recursive: true });
    writeFileSync(join(checkout, "package.json"), `${JSON.stringify({ name: "lookup-api", scripts: { test: "node --test" } })}\n`);
    writeFileSync(
      join(checkout, "src/health.controller.ts"),
      `@Controller()\nexport class HealthController {\n  @Get("health")\n  health() { return { status: "ok" }; }\n}\n`,
    );
    git(checkout, "init", "-b", "main");
    git(checkout, "add", ".");
    git(checkout, "commit", "-m", "seed");
    recordApiContracts(memory, { root: checkout, team: "team-a" });
    const before = memory.listNodes({ status: "active", type: "ApiContract", pageSize: 50 }).items;
    assert.equal(before.some((node) => node.title === "GET /health"), true);

    writeFileSync(
      join(checkout, "src/lookup.controller.ts"),
      `@Controller("api/v1/lookup")\nexport class LookupController {\n  @Get()\n  lookup() { return { phone: "x" }; }\n}\n`,
    );
    assert.equal(checkoutAllowsContractWrites(checkout), false);
    refreshRepoMemory(memory, {
      team: "team-a",
      targetRoot: checkout,
      targetRepos: [{ name: "api", repo: "example/api", defaultBranch: "main" }],
    });
    const dirty = memory.listNodes({ status: "active", type: "ApiContract", pageSize: 50 }).items;
    assert.equal(dirty.some((node) => node.title === "GET /health"), true);
    assert.equal(dirty.some((node) => node.title === "GET /api/v1/lookup"), false);

    const failed = await runEngineer({
      team: "team-a",
      title: TURN_1,
      humanGoal: TURN_1,
      plan: TURN_1,
      repos: [{ name: "api", repo: "example/api", defaultBranch: "main" }],
      teamDir: join(dataDir, "teams/team-a"),
      targetRoot: checkout,
      dataDir,
      provider: {
        id: "openai-compatible",
        modelId: "stub-engineer",
        async complete() {
          return "not-a-manifest";
        },
      },
    });
    assert.equal(failed.checks.some((check) => check.name === "generate" && check.ok === false), true);
    const afterFail = openWorkspaceMemory({ dataDir });
    try {
      const nodes = afterFail.listNodes({ status: "active", type: "ApiContract", pageSize: 50 }).items;
      assert.equal(nodes.some((node) => node.title === "GET /health"), true);
      assert.equal(nodes.some((node) => node.title === "GET /api/v1/lookup"), false);
    } finally {
      afterFail.close();
    }
  } finally {
    memory.close();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("successful engineer runs publish ApiContract nodes after generation passes", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "trio-213-mem-ok-"));
  const checkout = mkdtempSync(join(tmpdir(), "trio-213-mem-ok-repo-"));
  try {
    writeFileSync(join(checkout, "README.md"), "lookup\n");
    git(checkout, "init", "-b", "main");
    git(checkout, "add", ".");
    git(checkout, "commit", "-m", "seed");
    const result = await runEngineer({
      team: "team-a",
      title: "Add a lookup health service",
      humanGoal: "Add a lookup health service",
      plan: "Add a lookup health service",
      repos: [{ name: "api", repo: "example/api", defaultBranch: "main", stack: "node" }],
      teamDir: join(dataDir, "teams/team-a"),
      targetRoot: checkout,
      dataDir,
      provider: {
        id: "openai-compatible",
        modelId: "stub-engineer",
        async complete() {
          return `${passingManifest()}
<<<FILE: openapi.json>>>
${JSON.stringify({ openapi: "3.0.3", paths: { "/health": { get: { responses: { "200": { description: "Health" } } } } } })}
<<<END_FILE>>>
`;
        },
      },
    });
    assert.equal(result.checks.some((check) => check.name === "generate" && check.ok === true), true, JSON.stringify(result.checks));
    const memory = openWorkspaceMemory({ dataDir });
    try {
      const nodes = memory.listNodes({ status: "active", type: "ApiContract", pageSize: 50 }).items;
      assert.equal(nodes.some((node) => node.title === "GET /health"), true);
    } finally {
      memory.close();
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("@a2a-js/sdk stays pinned at ^0.3.14", () => {
  const manifest = JSON.parse(
    readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../agent-runtime/package.json"), "utf8"),
  ) as { dependencies?: Record<string, string> };
  assert.equal(manifest.dependencies?.["@a2a-js/sdk"], "^0.3.14");
});
