import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";

import { openTeamStore } from "../../team-store/src/index.ts";
import type { ModelProvider } from "../../model-provider/src/index.ts";
import { checkoutPath } from "../src/config.ts";
import { runEngineer } from "../src/delivery.ts";
import { handleChat, handleSelect } from "../src/engine.ts";
import { attachProductGate } from "../src/product-gate.ts";
import { optionCardSchema } from "../src/schema.ts";
import { prepareSiblingContracts } from "../src/sibling-contracts.ts";
import { linkBrowserCheckers } from "./fixture-browser-checkers.ts";

function git(cwd: string, ...args: string[]): string {
  const identity = ["-c", "user.name=seed", "-c", "user.email=seed@localhost"];
  return execFileSync("git", [...identity, ...args], { cwd, encoding: "utf8" }).trim();
}

function write(dir: string, name: string, text: string): void {
  mkdirSync(join(dir, name, ".."), { recursive: true });
  writeFileSync(join(dir, name), text);
}

const dockerfile = 'FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nEXPOSE 3000\nUSER node\nHEALTHCHECK CMD true\nCMD ["node", "server.js"]\n';
const server = 'const { createServer } = require("node:http");\nfunction start() {\n  const port = Number(process.env.PORT || 3000);\n  createServer((req, res) => {\n    if (req.url === "/health") {\n      res.writeHead(200, { "content-type": "application/json" });\n      res.end(JSON.stringify({ status: "ok" }));\n      return;\n    }\n    res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });\n    res.end("Northwind orders");\n  }).listen(port, "0.0.0.0");\n}\nif (require.main === module) start();\nmodule.exports = { start };\n';
const healthTest = 'const assert = require("node:assert/strict");\nconst { test } = require("node:test");\nconst { start } = require("../server.js");\ntest("server exports start", () => {\n  assert.equal(typeof start, "function");\n});\n';

function seedProduct(dir: string): void {
  mkdirSync(dir, { recursive: true });
  write(dir, "package.json", JSON.stringify({ name: "northwind-orders", scripts: { test: "node --test tests/health.test.js", start: "node server.js" } }, null, 2) + "\n");
  write(dir, "server.js", server);
  write(dir, "tests/health.test.js", healthTest);
  write(dir, "Dockerfile", dockerfile);
  attachProductGate(dir);
  linkBrowserCheckers(dir);
  git(dir, "init", "-b", "main");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "seed");
}

function runGate(dir: string): { status: number | null; out: string } {
  const ran = spawnSync(process.execPath, ["scripts/trio-product-gate.mjs"], {
    cwd: dir,
    encoding: "utf8",
    timeout: 120_000,
    env: { ...process.env, NODE_PATH: join(process.cwd(), "node_modules") },
  });
  return { status: ran.status, out: String(ran.stdout ?? "") + "\n" + String(ran.stderr ?? "") };
}

test("#279 the product gate fails a delivery whose diff is only .trio-delivery metadata", () => {
  const dir = mkdtempSync(join(tmpdir(), "trio-279-gate-"));
  try {
    seedProduct(dir);
    git(dir, "checkout", "-q", "-b", "trio/operations/abc123");
    write(dir, ".trio-delivery/abc123.json", JSON.stringify({ team: "operations", title: "Add order alerts", branch: "trio/operations/abc123" }, null, 2) + "\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "metadata only");
    const failed = runGate(dir);
    assert.notEqual(failed.status, 0, failed.out);
    assert.match(failed.out, /Fix: the builder produced no change/);
    write(dir, "alerts.js", "module.exports = { alerts: [] };\n");
    write(dir, "tests/alerts.test.js", 'const assert = require("node:assert/strict");\nconst { test } = require("node:test");\ntest("alerts start empty", () => {\n  assert.deepEqual(require("../alerts.js").alerts, []);\n});\n');
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "real change");
    const passed = runGate(dir);
    assert.equal(passed.status, 0, passed.out);
    assert.match(passed.out, /trio-product-gate: ok/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const forge = '#!/bin/sh\nif [ "$1 $2" = "issue create" ]; then echo https://github.com/example/northwind-api/issues/1; exit 0; fi\nif [ "$1 $2" = "issue list" ]; then echo \'[]\'; exit 0; fi\nif [ -f "$0.opened" ]; then\n  echo \'a pull request for branch "x" into branch "main" already exists:\' >&2\n  echo https://github.com/example/northwind-api/pull/2 >&2\n  exit 1\nfi\ntouch "$0.opened"\necho https://github.com/example/northwind-api/pull/2\n';

function githubEnv(scratch: string, remotes: string): void {
  const bin = join(scratch, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "gh"), forge);
  chmodSync(join(bin, "gh"), 0o755);
  Object.assign(process.env, {
    PATH: bin + delimiter + (process.env.PATH ?? ""),
    GITHUB_TOKEN: "stand-in",
    TRIO_DELIVERY_MODE: "github",
    TRIO_BUILDER_DRIVER: "tool-loop",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "url.file://" + remotes + "/.insteadOf",
    GIT_CONFIG_VALUE_0: "https://github.com/",
  });
}

function idleBuilder(onTurn?: (worktree: string) => void): ModelProvider {
  return {
    id: "bedrock",
    modelId: "stub-tools",
    complete: async () => "",
    converseTools: async () => {
      onTurn?.("");
      return { text: "done", toolCalls: [], stopReason: "end_turn" };
    },
  };
}

function remoteWithProduct(scratch: string): { remotes: string; remote: string } {
  const remotes = join(scratch, "remotes");
  const remote = join(remotes, "example/northwind-api.git");
  seedProduct(join(scratch, "seed"));
  git(scratch, "clone", "-q", "--bare", join(scratch, "seed"), remote);
  return { remotes, remote };
}

const repo = { name: "northwind-api", repo: "example/northwind-api", defaultBranch: "main" };

test("#279 GitHub delivery refuses a builder run that produced no product change and opens no pull request", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "trio-279-delivery-"));
  const saved = { ...process.env };
  try {
    const { remotes, remote } = remoteWithProduct(scratch);
    githubEnv(scratch, remotes);
    const teamDir = join(scratch, "data/teams/operations");
    const result = await runEngineer({
      team: "operations",
      title: "Add order alerts to the orders service",
      repos: [repo],
      teamDir,
      provider: idleBuilder(),
    });
    assert.equal(result.pullUrl, "");
    assert.equal(result.commit, "");
    assert.equal(result.checks.some((check) => !check.ok), true);
    assert.match(result.checks.map((check) => check.detail).join("\\n"), /Fix: the builder produced no change/);
    const branches = git(remote, "for-each-ref", "--format=%(refname)", "refs/heads");
    assert.equal(branches.split("\n").some((name) => name.includes("trio/operations")), false, branches);
  } finally {
    process.env = saved;
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("#279 the team chat says no change was produced and never offers Merge and deploy", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "trio-279-chat-"));
  const saved = { ...process.env };
  const store = openTeamStore({ team: "operations", dataDir: join(scratch, "data") });
  try {
    const { remotes } = remoteWithProduct(scratch);
    githubEnv(scratch, remotes);
    const ctx = {
      team: "operations",
      store,
      targetRepos: [repo],
      dataDir: join(scratch, "data"),
      engineerProvider: idleBuilder(),
    };
    await handleChat(ctx, "chief-of-staff", "Add order alerts to the orders service");
    const cardBlock = store.listMessages("chief-of-staff").flatMap((message) => message.blocks).find((block) => block.kind === "option-card");
    assert.ok(cardBlock !== undefined);
    const card = optionCardSchema.parse(cardBlock.payload);
    await handleSelect(ctx, "chief-of-staff", { cardId: card.id, optionIds: [card.options[0]?.id ?? "approve-build"] });
    const messages = store.listMessages("chief-of-staff");
    const text = messages.map((message) => message.text).join("\n");
    assert.match(text, /builder produced no change/);
    assert.equal(/Merge and deploy/.test(text), false, text);
    const deploy = messages.flatMap((message) => message.blocks).find((block) => block.kind === "option-card" && optionCardSchema.safeParse(block.payload).success && optionCardSchema.parse(block.payload).purpose === "deploy");
    assert.equal(deploy, undefined);
    assert.equal(store.listTasks().some((task) => task.qaVerdict === "pass"), false);
  } finally {
    store.close();
    process.env = saved;
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("#279 a retry after a failed builder run resumes the saved partial work", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "trio-279-retry-"));
  const saved = { ...process.env };
  try {
    const { remotes } = remoteWithProduct(scratch);
    githubEnv(scratch, remotes);
    const teamDir = join(scratch, "data/teams/operations");
    const checkout = checkoutPath(teamDir, repo);
    let turns = 0;
    const partial: ModelProvider = {
      id: "bedrock",
      modelId: "stub-tools",
      complete: async () => "",
      converseTools: async () => {
        turns += 1;
        if (turns === 1) {
          return {
            text: "",
            stopReason: "tool_use",
            toolCalls: [{ id: "a", name: "write_file", input: { path: "alerts.js", content: "module.exports = { alerts: [] };\n" } }],
          };
        }
        return { text: "stopped", toolCalls: [], stopReason: "end_turn" };
      },
    };
    const first = await runEngineer({ team: "operations", title: "Add order alerts to the orders service", repos: [repo], teamDir, provider: partial });
    assert.equal(first.pullUrl, "");
    const featureBranches = git(checkout, "for-each-ref", "--format=%(refname:short)", "refs/heads/trio/operations");
    assert.notEqual(featureBranches, "", "partial work should be saved on the feature branch");
    const savedFiles = git(checkout, "ls-tree", "-r", "--name-only", featureBranches.split("\n")[0] ?? "");
    assert.equal(savedFiles.split("\n").includes("alerts.js"), true, "partial work should survive the failed run");
    assert.equal(git(checkout, "branch", "--show-current"), "main");
    let sawPartial = false;
    const retry = await runEngineer({
      team: "operations",
      title: "Add order alerts to the orders service",
      repos: [repo],
      teamDir,
      provider: idleBuilder(() => {
        if (existsSync(join(checkout, "alerts.js"))) sawPartial = true;
      }),
    });
    assert.equal(sawPartial, true, "retry should start from the saved partial work");
    assert.equal(retry.pullUrl, "");
  } finally {
    process.env = saved;
    rmSync(scratch, { recursive: true, force: true });
  }
});

const backendOpenApi = {
  openapi: "3.0.3",
  info: { title: "northwind-api", version: "1.0.0" },
  paths: {
    "/orders/check": {
      get: {
        responses: {
          "200": {
            description: "Check result",
            content: { "application/json": { schema: { type: "object", properties: { result: { type: "object", properties: { verdict: { type: "string" }, reason: { type: "string" } } } } } } },
          },
        },
      },
    },
    "/orders/alerts": {
      get: {
        responses: {
          "200": {
            description: "Alerts",
            content: { "application/json": { schema: { type: "object", properties: { alerts: { type: "array", items: { type: "object", properties: { channel: { type: "string" }, severity: { type: "string" } } } } } } } },
          },
        },
      },
    },
    "/orders/notes": {
      post: {
        requestBody: { required: true, content: { "application/json": { schema: { type: "object", properties: { content: { type: "string" } } } } } },
        responses: {
          "201": {
            description: "Saved",
            content: { "application/json": { schema: { type: "object", properties: { id: { type: "string" }, nextSteps: { type: "array", items: { type: "string" } } } } } },
          },
        },
      },
    },
  },
};

function frontendSource(kind: "match" | "flat" | "array" | "rename" | "list"): string {
  const checkRead = kind === "flat" ? "  return { verdict: body.verdict, reason: body.reason };\n" : "  return { verdict: body.result.verdict, reason: body.result.reason };\n";
  const alertsRead = kind === "array" ? "  return body.map((alert) => alert.channel);\n" : "  return body.alerts.map((alert) => alert.channel + alert.severity);\n";
  const noteField = kind === "rename" ? "claim" : "content";
  const stepsRead = kind === "list" ? "  return body.steps;\n" : "  return body.nextSteps;\n";
  return [
    'function apiBase() {\n  return process.env.API_BASE_URL || "http://127.0.0.1:3001";\n}\n',
    "export const checkOrder = async () => {\n  const response = await fetch(apiBase() + \"/orders/check\", { cache: \"no-store\" });\n  const body = await response.json();\n" + checkRead + "}\n",
    "export const listAlerts = async () => {\n  const response = await fetch(apiBase() + \"/orders/alerts\");\n  const body = await response.json();\n" + alertsRead + "}\n",
    "export const saveNote = async (text) => {\n  const response = await fetch(apiBase() + \"/orders/notes\", {\n    method: \"POST\",\n    headers: { \"content-type\": \"application/json\" },\n    body: JSON.stringify({ " + noteField + ": text }),\n  });\n  const body = await response.json();\n" + stepsRead + "}\n",
  ].join("\n");
}

function workspacePair(kind: "match" | "flat" | "array" | "rename" | "list"): { root: string; web: string; api: string } {
  const root = mkdtempSync(join(tmpdir(), "trio-278-" + kind + "-"));
  const web = join(root, "products", "web");
  const api = join(root, "products", "api");
  mkdirSync(join(web, "app"), { recursive: true });
  mkdirSync(api, { recursive: true });
  write(web, "package.json", JSON.stringify({ name: "northwind-web", scripts: { test: "node --test tests/home.test.js", start: "node server.js" } }, null, 2) + "\n");
  write(web, "app/orders.js", frontendSource(kind));
  write(web, "app/use.js", "module.exports = [require(\"./orders.js\").checkOrder, require(\"./orders.js\").listAlerts, require(\"./orders.js\").saveNote];\n");
  write(web, "server.js", server);
  write(web, "tests/home.test.js", healthTest);
  write(web, "Dockerfile", dockerfile);
  attachProductGate(web, "node");
  linkBrowserCheckers(web);
  git(web, "init", "-b", "main");
  git(web, "add", "-A");
  git(web, "commit", "-q", "-m", "seed");
  git(web, "checkout", "-q", "-b", "trio/web/feature");
  write(web, "app/extra.js", "export const extra = 1;\n");
  write(web, "tests/extra.test.js", 'const assert = require("node:assert/strict");\nconst { test } = require("node:test");\ntest("extra feature marker", () => {\n  assert.equal(require("../server.js") !== undefined, true);\n});\n');
  write(api, "package.json", JSON.stringify({ name: "northwind-api" }) + "\n");
  write(api, "openapi.json", JSON.stringify(backendOpenApi, null, 2) + "\n");
  return { root, web, api };
}

for (const [kind, pattern] of [
  ["flat", /reads response field verdict at the top level, but the .* openapi\.json nests it under result/],
  ["array", /reads the response as an array, but the .* openapi\.json response for GET \/orders\/alerts is an object/],
  ["rename", /sends request field claim, but the .* openapi\.json request body for POST \/orders\/notes accepts content/],
  ["list", /reads response field steps, but the .* openapi\.json response for POST \/orders\/notes has id, nextSteps/],
] as const) {
  test("#278 the product gate catches a frontend/backend mismatch: " + kind, () => {
    const pair = workspacePair(kind);
    try {
      const before = readFileSync(join(pair.api, "openapi.json"), "utf8");
      const prompt = prepareSiblingContracts(pair.web);
      assert.match(prompt, /Read-only sibling backend contract/);
      assert.match(prompt, /\/orders\/notes/);
      assert.equal(readFileSync(join(pair.api, "openapi.json"), "utf8"), before);
      assert.equal(existsSync(join(pair.api, ".trio")), false);
      git(pair.web, "add", "-A");
      git(pair.web, "commit", "-q", "-m", "frontend change");
      const ran = runGate(pair.web);
      assert.notEqual(ran.status, 0, ran.out);
      assert.match(ran.out, pattern);
    } finally {
      rmSync(pair.root, { recursive: true, force: true });
    }
  });
}

test("#278 the product gate passes a frontend that matches the backend contract", () => {
  const pair = workspacePair("match");
  try {
    prepareSiblingContracts(pair.web);
    git(pair.web, "add", "-A");
    git(pair.web, "commit", "-q", "-m", "frontend change");
    const ran = runGate(pair.web);
    assert.equal(ran.status, 0, ran.out);
    assert.match(ran.out, /trio-product-gate: ok/);
  } finally {
    rmSync(pair.root, { recursive: true, force: true });
  }
});

function backendPair(kind: "match" | "flat" | "rename"): { root: string; web: string; api: string } {
  const pair = workspacePair(kind);
  const doc = JSON.parse(JSON.stringify(backendOpenApi)) as typeof backendOpenApi;
  write(pair.api, "package.json", JSON.stringify({ name: "northwind-api", scripts: { test: "node --test tests/health.test.js", start: "node server.js" } }, null, 2) + "\n");
  write(pair.api, "server.js", server);
  write(pair.api, "tests/health.test.js", healthTest);
  write(pair.api, "Dockerfile", dockerfile);
  write(pair.api, "openapi.json", JSON.stringify(doc, null, 2) + "\n");
  attachProductGate(pair.api, "node");
  linkBrowserCheckers(pair.api);
  git(pair.api, "init", "-b", "main");
  git(pair.api, "add", "-A");
  git(pair.api, "commit", "-q", "-m", "seed");
  git(pair.api, "checkout", "-q", "-b", "trio/api/feature");
  return pair;
}

for (const [kind, pattern] of [
  ["flat", /reads response field verdict at the top level, but this backend openapi\.json nests it under result/],
  ["rename", /sends request field claim, but this backend openapi\.json request body for POST \/orders\/notes accepts content/],
] as const) {
  test("#278 the backend product gate catches a sibling frontend mismatch: " + kind, () => {
    const pair = backendPair(kind);
    try {
      const webBefore = git(pair.web, "status", "--porcelain") + git(pair.web, "rev-parse", "HEAD");
      const prompt = prepareSiblingContracts(pair.api);
      assert.match(prompt, /Read-only sibling frontend API usage/);
      assert.match(prompt, /\/orders\/notes/);
      assert.equal(git(pair.web, "status", "--porcelain") + git(pair.web, "rev-parse", "HEAD"), webBefore);
      write(pair.api, "notes.js", "module.exports = { saved: true };\n");
      write(pair.api, "tests/notes.test.js", 'const assert = require("node:assert/strict");\nconst { test } = require("node:test");\ntest("notes saved", () => {\n  assert.equal(require("../notes.js").saved, true);\n});\n');
      git(pair.api, "add", "-A");
      git(pair.api, "commit", "-q", "-m", "backend change");
      const ran = runGate(pair.api);
      assert.notEqual(ran.status, 0, ran.out);
      assert.match(ran.out, pattern);
    } finally {
      rmSync(pair.root, { recursive: true, force: true });
    }
  });
}

test("#278 the backend product gate passes when the sibling frontend calls match this backend contract", () => {
  const pair = backendPair("match");
  try {
    prepareSiblingContracts(pair.api);
    write(pair.api, "notes.js", "module.exports = { saved: true };\n");
    write(pair.api, "tests/notes.test.js", 'const assert = require("node:assert/strict");\nconst { test } = require("node:test");\ntest("notes saved", () => {\n  assert.equal(require("../notes.js").saved, true);\n});\n');
    git(pair.api, "add", "-A");
    git(pair.api, "commit", "-q", "-m", "backend change");
    const ran = runGate(pair.api);
    assert.equal(ran.status, 0, ran.out);
    assert.match(ran.out, /trio-product-gate: ok/);
  } finally {
    rmSync(pair.root, { recursive: true, force: true });
  }
});
