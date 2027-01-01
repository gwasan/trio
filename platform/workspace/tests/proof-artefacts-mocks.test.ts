import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { proofProblems } from "../src/delivery-proof.ts";
import { journeyMockProblems } from "../src/journey-match.ts";
import { ensurePlaywrightLintRules } from "../src/scaffold-prepare.ts";

function findModule(name: string): string {
  const roots = [
    process.env.TRIO_LINT_MODULES ?? "",
    "/workspace/trio-v052-work/tmp/gate-compare/full-new/packages/eslint-config/node_modules",
    join(import.meta.dirname, "../../../node_modules"),
  ].filter(Boolean);
  for (const root of roots) {
    if (existsSync(join(root, name, "package.json"))) return join(root, name);
  }
  throw new Error("Missing lint module: " + name);
}

test("merge is refused when proof video, screenshots, or trace are missing", () => {
  const teamDir = mkdtempSync(join(tmpdir(), "trio-artefacts-"));
  try {
    const commit = "1234567890abcdef1234567890abcdef12345678";
    const dir = join(teamDir, "proof", commit);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "manifest.json"), JSON.stringify({
      commit,
      commits: { "example/web": commit },
      criteria: ["AC1"],
      recording: "journey.webm",
      shots: [{ criterion: "AC1", journey: "tests/home.spec.ts", passed: true, desktop: "ac1-desktop.png", mobile: "ac1-390.png", trace: "ac1-trace.zip" }],
      files: {},
    }));
    const problems = proofProblems({ teamDir, commit, criteria: ["AC1"] });
    assert.equal(problems.some((p) => p.includes("journey recording")), true, problems.join("\n"));
    assert.equal(problems.some((p) => p.includes("desktop screenshot is missing")), true, problems.join("\n"));
    assert.equal(problems.some((p) => p.includes("390px screenshot is missing")), true, problems.join("\n"));
    assert.equal(problems.some((p) => p.includes("journey trace is missing")), true, problems.join("\n"));
  } finally {
    rmSync(teamDir, { recursive: true, force: true });
  }
});

test("mocking routes in a proof journey fails both ESLint and the gate check", () => {
  const root = mkdtempSync(join(tmpdir(), "trio-route-mock-"));
  try {
    const extracted = spawnSync("tar", ["-xzf", join(import.meta.dirname, "fixtures/pr8-bc638e6.tar.gz"), "-C", root], { encoding: "utf8" });
    assert.equal(extracted.status, 0, extracted.stderr);
    const checkout = join(root, "pr8-bc638e6");
    spawnSync("git", ["init", "-q", "-b", "main"], { cwd: checkout });
    writeFileSync(join(checkout, ".git", "trio-acceptance.json"), JSON.stringify({ ids: ["AC1"], browserRequired: true }) + "\n");
    ensurePlaywrightLintRules(checkout);

    const mockedCode = [
      'import { expect, test } from "@playwright/test";',
      'test("mocked check", { tag: "@AC1" }, async ({ page }) => {',
      '  await page.route("**/api/health", (route) => route.fulfill({ status: 200, body: "{}" }));',
      '  await page.goto("/");',
      '  await expect(page.getByRole("main")).toBeVisible();',
      "});",
      "",
    ].join("\n");
    writeFileSync(join(checkout, "apps/truecontact-web/tests/home.spec.ts"), mockedCode);
    const gateProblems = journeyMockProblems(checkout);
    assert.equal(gateProblems.some((p) => p.includes("mocks network routes")), true, gateProblems.join("\n"));

    const configText = readFileSync(join(checkout, "packages/eslint-config/next.js"), "utf8");
    const start = configText.indexOf("export const trioPlaywrightLint = {");
    const end = configText.indexOf("\n};", start);
    const eslintPath = findModule("eslint");
    const pluginPath = findModule("eslint-plugin-playwright");
    const parserPath = findModule("@babel/eslint-parser");
    const presetPath = findModule("@babel/preset-typescript");
    const require = createRequire(join(dirname(dirname(eslintPath)), "package.json"));
    const eslint = require(eslintPath) as { Linter: new (options: { configType: string }) => { verify(code: string, config: unknown, options: { filename: string }): { ruleId: string | null; message: string }[] } };
    const pluginModule = require(pluginPath) as { default?: unknown; rules?: unknown };
    const playwright = pluginModule.rules === undefined ? pluginModule.default : pluginModule;
    const parserModule = require(parserPath) as { default?: unknown; parseForESLint?: unknown };
    const parser = parserModule.parseForESLint === undefined ? parserModule.default : parserModule;
    const block = configText.slice(start + "export const trioPlaywrightLint = ".length, end + 2);
    const generated = new Function("playwright", "return (" + block + ");")(playwright) as Record<string, unknown>;
    const linter = new eslint.Linter({ configType: "flat" });
    const messages = linter.verify(mockedCode, [{
      ...generated,
      languageOptions: { parser, parserOptions: { requireConfigFile: false, babelOptions: { presets: [presetPath] } } },
    }], { filename: "tests/home.spec.ts" });
    assert.equal(messages.some((m) => m.ruleId === "no-restricted-syntax" && m.message.includes("real backend")), true, JSON.stringify(messages));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the gate and the generated lint rule refuse every Playwright network mock, whatever the receiver is called", () => {
  const root = mkdtempSync(join(tmpdir(), "trio-mock-forms-"));
  try {
    const extracted = spawnSync("tar", ["-xzf", join(import.meta.dirname, "fixtures/pr8-bc638e6.tar.gz"), "-C", root, "--strip-components=1"], { encoding: "utf8" });
    assert.equal(extracted.status, 0, extracted.stderr);
    const file = join(root, "apps/truecontact-web/tests/home.spec.ts");
    const original = readFileSync(file, "utf8");
    assert.deepEqual(journeyMockProblems(root), []);
    for (const call of ["page.context().route(", "secondPage.route(", "page.routeWebSocket(", "shared.routeFromHAR("]) {
      writeFileSync(file, original + "\nawait " + call + "'**/api/health', () => undefined);\n");
      assert.equal(journeyMockProblems(root).length, 1, call);
    }
    ensurePlaywrightLintRules(root);
    const lint = readFileSync(join(root, "packages/eslint-config/next.js"), "utf8");
    for (const name of ["route", "routeFromHAR", "routeWebSocket"]) assert.equal(lint.includes("callee.property.name='" + name + "'"), true, name);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
