import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import type { ModelProvider } from "../../model-provider/src/index.ts";
import { generateProduct } from "../src/generate.ts";
import { generateProductRepo } from "../src/generate-products.ts";
import { attachProductGate, generatedTestProblems } from "../src/product-gate.ts";
import { readGateStamp, worktreeTreeHash, writeGateStamp } from "../src/gate-stamp.ts";
import "./fixture-browser-checkers.ts";

function git(cwd: string, args: readonly string[]): void {
  const ran = spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@localhost",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@localhost",
    },
  });
  assert.equal(ran.status, 0, `git ${args.join(" ")}: ${ran.stderr}`);
}

function scaffold(): string {
  const dir = mkdtempSync(join(tmpdir(), "trio-source-grep-css-"));
  generateProductRepo(dir, {
    name: "lookup",
    repo: "example/lookup",
    defaultBranch: "main",
    role: "frontend",
    stack: "nextjs",
    path: ".",
  });
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "scaffold"]);
  return dir;
}

const mixedSourceGrep = `const assert = require("node:assert/strict");
const { test } = require("node:test");
const { readFileSync } = require("node:fs");
test("home page source mentions the hero", () => {
  const page = readFileSync("app/page.tsx", "utf8");
  const css = readFileSync("app/globals.css", "utf8");
  assert.equal(page.includes("hero"), true);
  assert.equal(css.includes("--brand-primary"), true);
});
`;

function rejected(lines: readonly string[]): boolean {
  return lines.some(
    (line) => line.includes("only reads source files") || line.includes("reads application source"),
  );
}

test("a changed test that reads app/page.tsx and app/globals.css is rejected", async () => {
  const dir = scaffold();
  const previousDriver = process.env.TRIO_BUILDER_DRIVER;
  process.env.TRIO_BUILDER_DRIVER = "tool-loop";
  try {
    mkdirSync(join(dir, "apps/lookup/tests"), { recursive: true });
    writeFileSync(join(dir, "apps/lookup/tests/home.test.js"), mixedSourceGrep);
    assert.equal(rejected(generatedTestProblems(dir)), true, generatedTestProblems(dir).join("\n"));

    attachProductGate(dir, "nextjs");
    const gate = spawnSync(process.execPath, ["scripts/trio-product-gate.mjs"], {
      cwd: dir,
      encoding: "utf8",
      timeout: 110_000,
    });
    const gateOut = `${gate.stdout ?? ""}${gate.stderr ?? ""}`;
    assert.equal(gate.status === 0, false, gateOut);
    assert.match(gateOut, /only reads source files|reads application source/);

    git(dir, ["checkout", "-q", "--", "."]);
    git(dir, ["clean", "-fd"]);

    let turns = 0;
    const provider: ModelProvider = {
      id: "bedrock",
      modelId: "stub-tools",
      complete: async () => "",
      converseTools: async () => {
        turns += 1;
        if (turns === 1) {
          return {
            text: "",
            stopReason: "tool_use",
            toolCalls: [{ id: "t", name: "write_file", input: { path: "apps/lookup/tests/home.test.js", content: mixedSourceGrep } }],
          };
        }
        const tree = worktreeTreeHash(dir);
        writeGateStamp(dir, tree);
        assert.notEqual(tree, "");
        assert.equal(readGateStamp(dir), tree);
        return { text: "done", toolCalls: [], stopReason: "end_turn" };
      },
    };
    const result = await generateProduct({
      checkout: dir,
      team: "team-a",
      title: "Style the home page",
      provider,
      stack: "nextjs",
    });
    assert.equal(result.ok, false, result.detail);
    assert.match(result.detail, /only reads source files|reads application source/);
    const restored = readFileSync(join(dir, "apps/lookup/tests/home.test.js"), "utf8");
    assert.equal(restored.includes("readFileSync"), false);
    assert.equal(restored.includes("health route returns ok status payload"), true);
  } finally {
    if (previousDriver === undefined) delete process.env.TRIO_BUILDER_DRIVER;
    else process.env.TRIO_BUILDER_DRIVER = previousDriver;
    rmSync(dir, { recursive: true, force: true });
  }
});
