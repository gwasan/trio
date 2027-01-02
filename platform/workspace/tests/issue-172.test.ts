import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { handleChat, handleSelect } from "../src/engine.ts";
import { generateProduct } from "../src/generate.ts";
import { proposeCustomBot } from "../src/intent.ts";
import { optionCardSchema } from "../src/schema.ts";
import { openTeamStore } from "../../team-store/src/index.ts";
import type { ModelProvider } from "../../model-provider/src/index.ts";
import { linkBrowserCheckers } from "./fixture-browser-checkers.ts";
import "./fixture-browser-checkers.ts";
import {
  attachProductGate,
  bootProductHttp,
  productDockerfileProblems,
} from "../src/product-gate.ts";

const passingDockerfile =
  'FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nUSER node\nHEALTHCHECK CMD node -e "fetch(\'http://127.0.0.1:\'+(process.env.PORT||3000)+\'/health\').then((r)=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"\nCMD ["node", "server.js"]\n';

const passingHtmlServer = `const { createServer } = require("node:http");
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
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<!doctype html><html lang=\\"en\\"><head><meta name=\\"viewport\\" content=\\"width=device-width, initial-scale=1\\"><title>Lookup</title></head><body><main><h1>Lookup</h1><form><label for=\\"q\\">Query</label><input id=\\"q\\" name=\\"q\\"><button type=\\"submit\\">Search</button></form></main></body></html>");
  }).listen(port, "0.0.0.0");
}
if (require.main === module) start();
module.exports = { start };
`;

const passingTest = `const assert = require("node:assert/strict");
const { test } = require("node:test");
test("health payload is ok", () => {
  assert.equal(JSON.stringify({ status: "ok" }), '{"status":"ok"}');
});
`;

function gateEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return { ...process.env, NODE_PATH: join(process.cwd(), "node_modules"), ...extra };
}

function writeProduct(root: string, overrides: Record<string, string> = {}): void {
  const files: Record<string, string> = {
    "package.json": `${JSON.stringify({ scripts: { test: "node --test", start: "node server.js" }, devDependencies: { "@playwright/test": "1.66.0", "@axe-core/playwright": "4.14.1" } }, null, 2)}\n`,
    "server.js": passingHtmlServer,
    "tests/health.test.js": passingTest,
    Dockerfile: passingDockerfile,
    ...overrides,
  };
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

function stubProvider(script: (message: string) => string): ModelProvider {
  return {
    id: "openai-compatible",
    modelId: "stub-engineer",
    async complete(request) {
      return script(request.message);
    },
  };
}

test("custom bot setup keeps the requested name and structured skills", () => {
  const setup = proposeCustomBot("add a Harbor Watch bot with skills incident triage, paging, and evidence gathering");
  assert.equal(setup.role.includes("Custom bot"), false);
  assert.match(setup.role, /Harbor Watch/i);
  assert.equal(setup.skills.includes("add a Harbor Watch bot"), false);
  assert.match(setup.skills, /incident triage/i);
  assert.match(setup.skills, /paging/i);
  assert.match(setup.skills, /evidence gathering/i);
});

test("custom bot approval persists the requested role and skills", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "trio-172-bot-"));
  const store = openTeamStore({ team: "team-a", dataDir });
  try {
    const ctx = {
      team: "team-a",
      store,
      targetRepos: [{ name: "shop", repo: "example/shop", defaultBranch: "main" }],
    };
    await handleChat(ctx, "chief-of-staff", "add a Harbor Watch bot with skills incident triage, paging, and evidence gathering");
    const card = optionCardSchema.parse(
      store.listMessages("chief-of-staff").flatMap((message) => message.blocks).find((block) => block.kind === "option-card")?.payload,
    );
    await handleSelect(ctx, "chief-of-staff", { cardId: card.id, optionIds: ["approve-bot"] });
    const custom = store.listBots().find((bot) => /harbor/i.test(bot.role) || /harbor/i.test(bot.id));
    assert.ok(custom !== undefined);
    assert.equal(custom.role.includes("Custom bot"), false);
    assert.match(custom.role, /Harbor Watch/i);
    assert.equal(custom.skills.includes("add a Harbor Watch bot"), false);
    assert.match(custom.skills, /incident triage/i);
  } finally {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("a Dockerfile without a non-root USER or HEALTHCHECK fails deterministic validation", () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-172-docker-"));
  try {
    writeFileSync(join(checkout, "Dockerfile"), 'FROM node:22-alpine\nCMD ["node", "server.js"]\n');
    const missing = productDockerfileProblems(checkout, "Dockerfile");
    assert.equal(missing.some((line) => /USER/.test(line)), true);
    assert.equal(missing.some((line) => /HEALTHCHECK/.test(line)), true);
    writeFileSync(join(checkout, "Dockerfile"), passingDockerfile);
    assert.deepEqual(productDockerfileProblems(checkout, "Dockerfile"), []);
    writeFileSync(
      join(checkout, "Dockerfile"),
      'FROM node:22-alpine\nUSER root\nHEALTHCHECK CMD true\nCMD ["node", "server.js"]\n',
    );
    assert.equal(productDockerfileProblems(checkout, "Dockerfile").some((line) => /USER/.test(line)), true);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("an HTML product without a mobile viewport tag fails the live boot check", async () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-172-viewport-"));
  try {
    writeProduct(checkout, {
      "server.js": passingHtmlServer.replace(
        '<meta name=\\"viewport\\" content=\\"width=device-width, initial-scale=1\\">',
        "",
      ),
    });
    const boot = await bootProductHttp(checkout);
    assert.equal(boot.ok, false);
    assert.match(boot.out, /viewport/i);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("the attached product gate fails a source change that has no test change", () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-172-evidence-"));
  try {
    writeProduct(checkout);
    attachProductGate(checkout);
    const git = (args: string[]) => {
      const ran = spawnSync("git", args, { cwd: checkout, encoding: "utf8" });
      assert.equal(ran.status, 0, ran.stderr);
    };
    git(["init", "-b", "main"]);
    git(["config", "user.email", "gate@localhost"]);
    git(["config", "user.name", "gate"]);
    git(["add", "."]);
    git(["commit", "-m", "seed"]);
    writeFileSync(join(checkout, "server.js"), `${passingHtmlServer}\nmodule.exports.extra = true;\n`);
    const ran = spawnSync(process.execPath, ["scripts/trio-product-gate.mjs"], {
      cwd: checkout,
      encoding: "utf8",
      timeout: 30_000,
      env: gateEnv(),
    });
    assert.notEqual(ran.status, 0);
    assert.match(`${ran.stdout}\n${ran.stderr}`, /test/i);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

function gitIn(cwd: string, args: string[]): void {
  const ran = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(ran.status, 0, ran.stderr);
}

function seedGitProduct(checkout: string): void {
  writeProduct(checkout);
  attachProductGate(checkout);
  gitIn(checkout, ["init", "-b", "main"]);
  gitIn(checkout, ["config", "user.email", "gate@localhost"]);
  gitIn(checkout, ["config", "user.name", "gate"]);
  gitIn(checkout, ["add", "."]);
  gitIn(checkout, ["commit", "-m", "seed"]);
}

test("the attached product gate fails a committed source change that has no test change", () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-172-committed-evidence-"));
  try {
    seedGitProduct(checkout);
    gitIn(checkout, ["checkout", "-b", "feature"]);
    writeFileSync(join(checkout, "server.js"), passingHtmlServer.replace("Lookup", "Lookup service"));
    gitIn(checkout, ["add", "server.js"]);
    gitIn(checkout, ["commit", "-m", "source only"]);
    const ran = spawnSync(process.execPath, ["scripts/trio-product-gate.mjs"], {
      cwd: checkout,
      encoding: "utf8",
      timeout: 30_000,
      env: gateEnv(),
    });
    assert.notEqual(ran.status, 0);
    assert.match(`${ran.stdout}\n${ran.stderr}`, /product source changed without adding or updating an automated test/);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("the attached product gate passes a committed source change that updates a test", () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-172-committed-test-"));
  try {
    seedGitProduct(checkout);
    gitIn(checkout, ["checkout", "-b", "feature"]);
    writeFileSync(join(checkout, "server.js"), passingHtmlServer.replace("Lookup", "Lookup service"));
    writeFileSync(
      join(checkout, "tests/health.test.js"),
      `${passingTest}test("health status stays ok", () => {\n  assert.equal("ok", "ok");\n});\n`,
    );
    gitIn(checkout, ["add", "server.js", "tests/health.test.js"]);
    gitIn(checkout, ["commit", "-m", "source and test"]);
    linkBrowserCheckers(checkout);
    const ran = spawnSync(process.execPath, ["scripts/trio-product-gate.mjs"], {
      cwd: checkout,
      encoding: "utf8",
      timeout: 30_000,
      env: gateEnv(),
    });
    assert.equal(ran.status, 0, `${ran.stdout}\n${ran.stderr}`);
    assert.match(`${ran.stdout}\n${ran.stderr}`, /trio-product-gate: ok/);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("the attached product gate fails in CI when Playwright is unavailable", () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-172-require-browser-"));
  try {
    writeProduct(checkout);
    attachProductGate(checkout);
    const ran = spawnSync(process.execPath, ["scripts/trio-product-gate.mjs"], {
      cwd: checkout,
      encoding: "utf8",
      timeout: 30_000,
      env: gateEnv({ CI: "true", NODE_PATH: "", TRIO_SKIP_BROWSER_CHECKERS: "1" }),
    });
    assert.notEqual(ran.status, 0);
    assert.match(`${ran.stdout}\n${ran.stderr}`, /Playwright|browser/i);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("the attached product gate skips evidence on an untracked checkout", () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-172-untracked-"));
  try {
    writeProduct(checkout);
    attachProductGate(checkout);
    linkBrowserCheckers(checkout);
    const ran = spawnSync(process.execPath, ["scripts/trio-product-gate.mjs"], {
      cwd: checkout,
      encoding: "utf8",
      timeout: 30_000,
      env: gateEnv(),
    });
    assert.equal(ran.status, 0, `${ran.stdout}\n${ran.stderr}`);
    assert.match(`${ran.stdout}\n${ran.stderr}`, /trio-product-gate: ok/);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("the attached product gate fails a workaround comment and an unused export", () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-172-hygiene-"));
  try {
    writeProduct(checkout, {
      "lib.js": "exports.unusedHelper = function unusedHelper() { return 1; };\n",
      "server.js": `${passingHtmlServer}\n// workaround for local timing\n`,
    });
    attachProductGate(checkout);
    const ran = spawnSync(process.execPath, ["scripts/trio-product-gate.mjs"], {
      cwd: checkout,
      encoding: "utf8",
      timeout: 30_000,
      env: gateEnv(),
    });
    assert.notEqual(ran.status, 0);
    assert.match(`${ran.stdout}\n${ran.stderr}`, /comment|unused/i);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("generateProduct refuses a Dockerfile that still runs as root", async () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-172-generate-docker-"));
  try {
    const result = await generateProduct({
      checkout,
      team: "team-a",
      title: "Add a lookup health service",
      provider: stubProvider(() =>
        JSON.stringify({
          files: [
            {
              path: "package.json",
              content: `${JSON.stringify({ scripts: { test: "node --test", start: "node server.js" }, devDependencies: { "@playwright/test": "1.66.0", "@axe-core/playwright": "4.14.1" } }, null, 2)}\n`,
            },
            { path: "server.js", content: passingHtmlServer },
            { path: "tests/health.test.js", content: passingTest },
            { path: "Dockerfile", content: 'FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nCMD ["node", "server.js"]\n' },
          ],
          summary: "Lookup health service.",
          testCommand: "npm test",
          dockerfilePath: "Dockerfile",
        }),
      ),
    });
    assert.equal(result.ok, false);
    assert.match(result.detail, /USER|HEALTHCHECK/);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("package.json exposes pnpm rehearsal and the rehearsal script exists", () => {
  const pkg = JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf8")) as { scripts?: { rehearsal?: string } };
  assert.equal(typeof pkg.scripts?.rehearsal, "string");
  assert.match(pkg.scripts?.rehearsal ?? "", /demo-rehearsal/);
  assert.equal(existsSync(join(process.cwd(), "scripts/demo-rehearsal.mjs")), true);
});
