import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";

import type { ModelProvider } from "../../model-provider/src/index.ts";
import { runEngineer } from "../src/delivery.ts";
import { attachProductGate } from "../src/product-gate.ts";
import { DELIVERY_STAMP_REFUSAL, readGateStamp, worktreeTreeHash, writeGateStamp } from "../src/gate-stamp.ts";
import { linkBrowserCheckers } from "./fixture-browser-checkers.ts";

process.env.TRIO_BUILDER_DRIVER = "tool-loop";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=seed", "-c", "user.email=seed@localhost", ...args], { cwd, encoding: "utf8" }).trim();
}

function write(dir: string, name: string, text: string): void {
  mkdirSync(join(dir, name, ".."), { recursive: true });
  writeFileSync(join(dir, name), text);
}

test("delivery reports no product change before a missing gate stamp", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "trio-stamp-order-"));
  const saved = { ...process.env };
  try {
    const seed = join(scratch, "seed");
    mkdirSync(seed, { recursive: true });
    write(seed, "package.json", JSON.stringify({ name: "northwind-orders", scripts: { test: "node --test tests/health.test.js", start: "node server.js" } }) + "\n");
    write(seed, "server.js", "const { createServer } = require(\"node:http\");\ncreateServer((req, res) => {\n  if (req.url === \"/health\") { res.writeHead(200, { \"content-type\": \"application/json\" }); res.end(JSON.stringify({ status: \"ok\" })); return; }\n  res.writeHead(200, { \"content-type\": \"text/plain\" }); res.end(\"orders\");\n}).listen(Number(process.env.PORT || 3000), \"0.0.0.0\");\n");
    write(seed, "tests/health.test.js", "const { test } = require(\"node:test\");\ntest(\"health\", () => {});\n");
    write(seed, "Dockerfile", "FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nUSER node\nHEALTHCHECK CMD true\nCMD [\"node\", \"server.js\"]\n");
    attachProductGate(seed);
    linkBrowserCheckers(seed);
    git(seed, "init", "-b", "main");
    git(seed, "add", "-A");
    git(seed, "commit", "-q", "-m", "seed");
    const remotes = join(scratch, "remotes");
    const remote = join(remotes, "example/northwind-api.git");
    mkdirSync(remotes, { recursive: true });
    git(scratch, "clone", "-q", "--bare", seed, remote);
    const bin = join(scratch, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "gh"), "#!/bin/sh\nif [ \"$1 $2\" = \"issue list\" ]; then echo '[]'; exit 0; fi\nif [ \"$1 $2\" = \"issue create\" ]; then echo https://github.com/example/northwind-api/issues/1; exit 0; fi\necho https://github.com/example/northwind-api/pull/2\n");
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
    const provider: ModelProvider = {
      id: "bedrock" as const,
      modelId: "stub-tools",
      complete: async () => "",
      converseTools: async () => ({ text: "done", toolCalls: [], stopReason: "end_turn" }),
    };
    const result = await runEngineer({
      team: "operations",
      title: "Add order alerts to the orders service",
      repos: [{ name: "northwind-api", repo: "example/northwind-api", defaultBranch: "main" }],
      teamDir: join(scratch, "data/teams/operations"),
      provider,
    });
    const detail = result.checks.map((check) => check.detail).join("\n");
    assert.equal(result.pullUrl, "");
    assert.match(detail, /Fix: the builder produced no change/);
    assert.equal(detail.includes(DELIVERY_STAMP_REFUSAL), false, detail);
  } finally {
    process.env = saved;
    rmSync(scratch, { recursive: true, force: true });
  }
});

import { generateWorkspaceProducts } from "../src/generate-products.ts";
import { loadTargetRepos } from "../src/config.ts";
import { handleChat, handleSelect } from "../src/engine.ts";
import { openTeamStore } from "../../team-store/src/index.ts";
import { optionCardSchema } from "../src/schema.ts";

function teamYaml(paths: readonly string[]): string {
  return [
    "targetRepos:",
    "  - name: web",
    "    repo: example/web",
    "    defaultBranch: main",
    "    path: products/web",
    "    ownedPaths:",
    ...paths.map((path) => '      - "' + path + '"'),
    "",
  ].join("\n");
}

test("cross-team stop is reported before a missing gate stamp", async () => {
  const root = mkdtempSync(join(tmpdir(), "trio-stamp-cross-"));
  const saved = { ...process.env };
  try {
    process.env.TRIO_DELIVERY_MODE = "local";
    process.env.TRIO_BUILDER_DRIVER = "tool-loop";
    write(root, "trio.config.yaml", JSON.stringify({
      products: [{ name: "web", repo: "example/web", defaultBranch: "main", role: "frontend", stack: "nextjs", path: "products/web", contexts: ["alpha", "beta"] }],
    }));
    generateWorkspaceProducts(root);
    write(root, "config/teams/platform/team.yaml", teamYaml(["apps/web/app/page.tsx", "apps/web/app/layout.tsx", "apps/web/app/context-nav.tsx", "apps/web/app/globals.css"]));
    write(root, "config/teams/alpha/team.yaml", teamYaml(["apps/web/app/alpha/**", "apps/web/tests/alpha/**"]));
    write(root, "config/teams/beta/team.yaml", teamYaml(["apps/web/app/beta/**", "apps/web/tests/beta/**"]));
    const repo = join(root, "products/web");
    git(repo, "init", "-q", "-b", "main");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "seed");
    const prompts: string[] = [];
    let turn = 0;
    const provider = {
      id: "bedrock" as const,
      modelId: "stub-tools",
      complete: async () => JSON.stringify({
        reply: "Here is a plan for the shell.",
        options: [
          { id: "shell", label: "Shell layout only", detail: "Build the shared layout and home page inside the platform paths." },
          { id: "hold", label: "Hold for now", detail: "Save the plan without starting work." },
        ],
      }),
      converseTools: async (...args: unknown[]) => {
        prompts.push(JSON.stringify(args));
        turn += 1;
        if (turn % 2 === 1) {
          return {
            text: "",
            stopReason: "tool_use",
            toolCalls: [
              { id: "w0", name: "write_file", input: { path: "apps/web/app/alpha/nav.ts", content: "export const nav = { href: \"/alpha\", label: \"Alpha\" };\n" } },
            ],
          };
        }
        return { text: "done", toolCalls: [], stopReason: "end_turn" };
      },
    };
    const store = openTeamStore({ team: "platform", dataDir: join(root, "data") });
    const ctx = {
      team: "platform",
      store,
      teams: ["platform", "alpha", "beta"],
      targetRepos: loadTargetRepos(root, "platform"),
      configRoot: root,
      targetRoot: repo,
      dataDir: join(root, "data"),
      provider,
    };
    await handleChat(ctx, "chief-of-staff", "Build the product shell");
    const plan = store.listMessages("chief-of-staff").flatMap((message) => message.blocks).filter((block) => block.kind === "option-card").map((block) => optionCardSchema.parse(block.payload)).find((card) => card.purpose === "plan");
    assert.ok(plan);
    const shellOption = plan.options.find((option) => option.label === "Shell layout only") ?? plan.options[0];
    await handleSelect(ctx, "chief-of-staff", { cardId: plan.id, optionIds: [shellOption?.id ?? "shell"] });
    const text = store.listMessages("chief-of-staff").map((message) => message.text).join("\n") + "\n" + prompts.join("\n");
    assert.equal(Math.ceil(prompts.length / 2), 1, text);
    assert.match(text, /owned by team alpha/);
    assert.equal(text.includes(DELIVERY_STAMP_REFUSAL), false, text);
    store.close();
  } finally {
    process.env = saved;
    rmSync(root, { recursive: true, force: true });
  }
});

test("ownership stop is reported before a missing gate stamp", async () => {
  const root = mkdtempSync(join(tmpdir(), "trio-stamp-own-"));
  const saved = { ...process.env };
  try {
    process.env.TRIO_BUILDER_DRIVER = "tool-loop";
    delete process.env.TRIO_DELIVERY_MODE;
    const team = (owned: string): string => [
      "targetRepos:",
      "  - name: platform-app",
      "    repo: example/platform-app",
      "    defaultBranch: main",
      "    path: products/platform-app",
      "    ownedPaths:",
      '      - "' + owned + '"',
      "",
    ].join("\n");
    write(root, "config/teams/team-a/team.yaml", team("apps/web/app/billing/**"));
    write(root, "config/teams/team-b/team.yaml", team("apps/web/app/support/**"));
    const repo = join(root, "products/platform-app");
    write(repo, "package.json", JSON.stringify({ name: "platform-app", scripts: { test: "node --test tests/health.test.js", start: "node server.js" } }) + "\n");
    write(repo, "server.js", "module.exports = {};\n");
    write(repo, "tests/health.test.js", "const { test } = require(\"node:test\");\ntest(\"health\", () => {});\n");
    write(repo, "apps/web/app/billing/page.tsx", "export const billing = 1;\n");
    write(repo, "apps/web/app/support/page.tsx", "export const supportMarker = 2;\n");
    write(repo, "Dockerfile", "FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nUSER node\nHEALTHCHECK CMD true\nCMD [\"node\", \"server.js\"]\n");
    attachProductGate(repo, "node");
    linkBrowserCheckers(repo);
    git(repo, "init", "-q", "-b", "main");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "seed");
    const prompts: string[] = [];
    const provider = {
      id: "bedrock" as const,
      modelId: "stub-tools",
      complete: async () => "",
      converseTools: async (...args: unknown[]) => {
        prompts.push(JSON.stringify(args));
        if (prompts.length === 1) {
          return { text: "", stopReason: "tool_use", toolCalls: [{ id: "a", name: "write_file", input: { path: "apps/web/app/support/page.tsx", content: "export const supportMarker = 4;\n" } }] };
        }
        return { text: "done", toolCalls: [], stopReason: "end_turn" };
      },
    };
    const result = await runEngineer({
      team: "team-a",
      title: "Update billing",
      repos: loadTargetRepos(root, "team-a"),
      teamDir: join(root, "data/teams/team-a"),
      configRoot: root,
      provider,
    });
    const detail = result.checks.map((check) => check.detail).join("\n") + "\n" + prompts.join("\n");
    assert.match(detail, /apps\/web\/app\/support\/page.tsx is outside team team-a's owned paths \(owned by team-b\)/);
    assert.equal(detail.includes(DELIVERY_STAMP_REFUSAL), false, detail);
    assert.equal(Math.ceil(prompts.length / 2), 1, detail);
  } finally {
    process.env = saved;
    rmSync(root, { recursive: true, force: true });
  }
});

test("valid builder stamp is not invalidated by Trio post-builder writes", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "trio-stamp-postwrite-"));
  const saved = { ...process.env };
  try {
    const seed = join(scratch, "seed");
    mkdirSync(seed, { recursive: true });
    write(seed, "package.json", JSON.stringify({ name: "northwind-orders", scripts: { test: "node --test tests/health.test.js", start: "node server.js" } }) + "\n");
    write(seed, "server.js", "const { createServer } = require(\"node:http\");\ncreateServer((req, res) => {\n  if (req.url === \"/health\") { res.writeHead(200, { \"content-type\": \"application/json\" }); res.end(JSON.stringify({ status: \"ok\" })); return; }\n  res.writeHead(200, { \"content-type\": \"text/plain\" }); res.end(\"orders\");\n}).listen(Number(process.env.PORT || 3000), \"0.0.0.0\");\n");
    write(seed, "tests/health.test.js", "const { test } = require(\"node:test\");\ntest(\"health\", () => {});\n");
    write(seed, "Dockerfile", "FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nUSER node\nHEALTHCHECK CMD true\nCMD [\"node\", \"server.js\"]\n");
    linkBrowserCheckers(seed);
    git(seed, "init", "-b", "main");
    git(seed, "add", "-A");
    git(seed, "commit", "-q", "-m", "seed");
    const remotes = join(scratch, "remotes");
    const remote = join(remotes, "example/northwind-api.git");
    mkdirSync(remotes, { recursive: true });
    git(scratch, "clone", "-q", "--bare", seed, remote);
    const bin = join(scratch, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "gh"), "#!/bin/sh\nif [ \"$1 $2\" = \"issue list\" ]; then echo '[]'; exit 0; fi\nif [ \"$1 $2\" = \"issue create\" ]; then echo https://github.com/example/northwind-api/issues/1; exit 0; fi\nif [ \"$1 $2\" = \"pr list\" ]; then echo '[]'; exit 0; fi\necho https://github.com/example/northwind-api/pull/2\n");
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
    const teamDir = join(scratch, "data/teams/operations");
    const checkout = join(teamDir, "checkout/example__northwind-api");
    let turns = 0;
    const provider: ModelProvider = {
      id: "bedrock" as const,
      modelId: "stub-tools",
      complete: async () => "",
      converseTools: async () => {
        turns += 1;
        if (turns % 2 === 1) {
          return {
            text: "",
            stopReason: "tool_use",
            toolCalls: [
              { id: "w0", name: "write_file", input: { path: "tests/orders.test.js", content: "const { test } = require(\"node:test\");\ntest(\"orders\", () => {});\n" } },
            ],
          };
        }
        const tree = worktreeTreeHash(checkout);
        writeGateStamp(checkout, tree);
        assert.notEqual(tree, "");
        assert.equal(readGateStamp(checkout), tree);
        return { text: "done", toolCalls: [], stopReason: "end_turn" };
      },
    };
    const result = await runEngineer({
      team: "operations",
      title: "Add an orders unit test",
      repos: [{ name: "northwind-api", repo: "example/northwind-api", defaultBranch: "main" }],
      teamDir,
      provider,
    });
    const detail = result.checks.map((check) => check.detail).join("\n");
    assert.equal(Math.ceil(turns / 2), 1, detail);
    assert.equal(detail.includes(DELIVERY_STAMP_REFUSAL), false, detail);
    assert.equal(result.pullUrl, "https://github.com/example/northwind-api/pull/2", detail);
  } finally {
    process.env = saved;
    rmSync(scratch, { recursive: true, force: true });
  }
});
