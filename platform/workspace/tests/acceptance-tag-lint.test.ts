import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { acceptanceCoverageProblems, journeyTagProblems } from "../src/journey-match.ts";
import { attachProductGate } from "../src/product-gate.ts";
import { ensurePlaywrightLintRules } from "../src/scaffold-prepare.ts";

function modules(name: string): string | undefined {
  const roots = [
    process.env.TRIO_LINT_MODULES ?? "",
    join(import.meta.dirname, "../../../node_modules"),
  ].filter(Boolean);
  for (const root of roots) {
    if (existsSync(join(root, name, "package.json"))) return join(root, name);
  }
  return undefined;
}

type LintMessage = { ruleId: string | null; message: string; line: number; severity: number };
type LinterLike = {
  verify(code: string, config: unknown, options: { filename: string }): LintMessage[];
};

function link(target: string, source: string): void {
  mkdirSync(dirname(target), { recursive: true });
  if (!existsSync(target)) symlinkSync(source, target, "dir");
}

test("PR 8 replay fails the acceptance tag lint and coverage checks, and a describe-tagged fix passes both", async () => {
  const root = mkdtempSync(join(tmpdir(), "trio-tag-lint-"));
  try {
    const extracted = spawnSync("tar", ["-xzf", join(import.meta.dirname, "fixtures/pr8-bc638e6.tar.gz"), "-C", root], { encoding: "utf8" });
    assert.equal(extracted.status, 0, extracted.stderr);
    const checkout = join(root, "pr8-bc638e6");
    const web = join(checkout, "apps/truecontact-web");
    const trioModules = join(import.meta.dirname, "../../../node_modules");
    link(join(web, "node_modules"), trioModules);
    assert.equal(spawnSync("git", ["init", "-q", "-b", "main"], { cwd: checkout }).status, 0);
    const gitDir = join(checkout, ".git");
    writeFileSync(join(gitDir, "trio-acceptance.json"), JSON.stringify({ ids: ["AC1"], browserRequired: true }) + "\n");

    const written = ensurePlaywrightLintRules(checkout);
    assert.equal(written.includes("packages/eslint-config/next.js"), true);
    assert.deepEqual(ensurePlaywrightLintRules(checkout), []);
    const configText = readFileSync(join(checkout, "packages/eslint-config/next.js"), "utf8");
    const start = configText.indexOf("export const trioPlaywrightLint = {");
    const end = configText.indexOf("\n};", start);
    assert.equal(start >= 0 && end > start, true);

    const eslintPath = modules("eslint");
    const pluginPath = modules("eslint-plugin-playwright");
    const parserPath = modules("@babel/eslint-parser");
    const presetPath = modules("@babel/preset-typescript");
    const canLint = eslintPath !== undefined && pluginPath !== undefined && parserPath !== undefined && presetPath !== undefined;
    assert.equal(canLint, true, "ESLint and eslint-plugin-playwright must be available so the tag lint actually runs.");

    let lint: ((code: string) => LintMessage[]) | undefined;
    if (canLint) {
      const require = createRequire(join(dirname(dirname(eslintPath)), "package.json"));
      const eslint = require(eslintPath) as { Linter: new (options: { configType: string }) => LinterLike };
      const pluginModule = require(pluginPath) as { default?: unknown; rules?: unknown };
      const playwright = pluginModule.rules === undefined ? pluginModule.default : pluginModule;
      const parserModule = require(parserPath) as { default?: unknown; parseForESLint?: unknown };
      const parser = parserModule.parseForESLint === undefined ? parserModule.default : parserModule;
      const block = configText.slice(start + "export const trioPlaywrightLint = ".length, end + 2);
      const generated = new Function("playwright", "return (" + block + ");")(playwright) as Record<string, unknown>;
      const linter = new eslint.Linter({ configType: "flat" });
      const config = [{
        ...generated,
        languageOptions: {
          parser,
          parserOptions: {
            requireConfigFile: false,
            babelOptions: { presets: [presetPath] },
          },
        },
      }];
      lint = (code) => linter.verify(code, config, { filename: "tests/home.spec.ts" }).filter((message) =>
        message.ruleId === null || message.ruleId === "playwright/require-tags" || message.ruleId === "playwright/valid-test-tags");
    }

    const file = join(web, "tests/home.spec.ts");
    const beforeText = readFileSync(file, "utf8");
    const beforeCoverage = acceptanceCoverageProblems(checkout, gitDir);
    const beforeTags = journeyTagProblems(checkout, gitDir);
    assert.deepEqual(beforeCoverage, ["Fix: acceptance criterion has no journey: AC1"]);
    assert.equal(beforeTags.length, 8, beforeTags.join("\n"));

    const beforeLint = lint?.(beforeText);
    if (beforeLint !== undefined) {
      assert.equal(beforeLint.filter((message) => message.ruleId === "playwright/require-tags").length, 8, JSON.stringify(beforeLint));
      assert.equal(beforeLint.every((message) => message.severity === 2), true, JSON.stringify(beforeLint));
    }

    const marker = 'import { expect, test } from "@playwright/test";';
    assert.equal(beforeText.includes(marker), true);
    const fixed = beforeText.replace(marker, marker + '\n\ntest.describe("Product journeys", { tag: "@AC1" }, () => {') + "\n});\n";
    writeFileSync(file, fixed);

    const afterCoverage = acceptanceCoverageProblems(checkout, gitDir);
    const afterTags = journeyTagProblems(checkout, gitDir);
    const afterLint = lint?.(fixed);
    assert.deepEqual(afterCoverage, []);
    assert.deepEqual(afterTags, []);
    if (afterLint !== undefined && lint !== undefined) {
      assert.deepEqual(afterLint, []);
      const wrong = lint('const { test } = require("@playwright/test");\ntest("unrelated", { tag: "@smoke" }, () => {});\n');
      assert.equal(wrong.some((message) => message.ruleId === "playwright/valid-test-tags"), true, JSON.stringify(wrong));
    }

    const formatLint = (messages: LintMessage[] | undefined): string => messages === undefined
      ? "ESLint: not run (lint dependencies unavailable)"
      : messages.length === 0 ? "ESLint: PASS" : "ESLint: FAIL\n" + messages.map((message) => "  line " + String(message.line) + " " + String(message.ruleId) + ": " + message.message).join("\n");
    const format = (title: string, lintResult: LintMessage[] | undefined, coverage: string[], tags: string[]): string => [
      title,
      formatLint(lintResult),
      "Coverage: " + (coverage.length === 0 ? "PASS" : "FAIL\n" + coverage.map((line) => "  " + line).join("\n")),
      "Journey tags: " + (tags.length === 0 ? "PASS" : "FAIL\n" + tags.map((line) => "  " + line).join("\n")),
      "",
    ].join("\n");
    const evidence = process.env.TRIO_TAG_EVIDENCE_DIR;
    if (evidence !== undefined) {
      mkdirSync(evidence, { recursive: true });
      writeFileSync(join(evidence, "pr8-before.txt"), format("PR 8 replay bc638e69e40e, before", beforeLint, beforeCoverage, beforeTags));
      writeFileSync(join(evidence, "pr8-after.txt"), format("PR 8 fixed fixture with describe-level @AC1, after", afterLint, afterCoverage, afterTags));
      const smokeLint = lint?.('const { test } = require("@playwright/test");\ntest("unrelated", { tag: "@smoke" }, () => {});\n');
      writeFileSync(join(evidence, "smoke-tag-fail.txt"), format("@smoke-only test against brief AC ids [AC1]", smokeLint, [], []));
    }

    attachProductGate(checkout, "turborepo");
    writeFileSync(file, beforeText);
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    delete env.TRIO_EVALUATOR;
    const gate = spawnSync(process.execPath, ["scripts/trio-product-gate.mjs"], { cwd: checkout, encoding: "utf8", env, timeout: 300000 });
    const output = String(gate.stdout ?? "") + String(gate.stderr ?? "");
    assert.notEqual(gate.status, 0, output);
    assert.equal(output.includes("Fix: acceptance criterion has no journey: AC1"), true, output);
    assert.equal(output.includes("Fix: Playwright test has no acceptance criterion tag:"), true, output);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("PR 6 replay as-is fails lint, coverage, and the builder gate with untagged and title-prefix messages", async () => {
  const root = mkdtempSync(join(tmpdir(), "trio-pr6-lint-"));
  try {
    const extracted = spawnSync("tar", ["-xzf", join(import.meta.dirname, "fixtures/pr6-c5c71d0.tar.gz"), "-C", root], { encoding: "utf8" });
    assert.equal(extracted.status, 0, extracted.stderr);
    const checkout = join(root, "pr6-c5c71d0");
    const web = join(checkout, "apps/truecontact-web");
    link(join(web, "node_modules"), join(import.meta.dirname, "../../../node_modules"));
    assert.equal(spawnSync("git", ["init", "-q", "-b", "main"], { cwd: checkout }).status, 0);
    const gitDir = join(checkout, ".git");
    writeFileSync(join(gitDir, "trio-acceptance.json"), JSON.stringify({ ids: ["AC1"], browserRequired: true }) + "\n");
    ensurePlaywrightLintRules(checkout);
    const coverage = acceptanceCoverageProblems(checkout, gitDir);
    const tags = journeyTagProblems(checkout, gitDir);
    assert.deepEqual(coverage, ["Fix: acceptance criterion has no journey: AC1"]);
    assert.equal(tags.some((line) => line.startsWith("Fix: title prefix is not accepted as an acceptance criterion tag:")), true, tags.join("\n"));
    assert.equal(tags.some((line) => line.startsWith("Fix: Playwright test has no acceptance criterion tag:")), true, tags.join("\n"));
    const evidence = process.env.TRIO_TAG_EVIDENCE_DIR;
    if (evidence !== undefined) {
      mkdirSync(evidence, { recursive: true });
      writeFileSync(join(evidence, "pr6-as-is.txt"), ["PR 6 replay c5c71d0 as-is", "Coverage: FAIL", ...coverage.map((line) => "  " + line), "Journey tags: FAIL", ...tags.map((line) => "  " + line), ""].join("\n"));
    }
    attachProductGate(checkout, "turborepo");
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    delete env.TRIO_EVALUATOR;
    const gate = spawnSync(process.execPath, ["scripts/trio-product-gate.mjs"], { cwd: checkout, encoding: "utf8", env, timeout: 300000 });
    const output = String(gate.stdout ?? "") + String(gate.stderr ?? "");
    assert.notEqual(gate.status, 0, output);
    assert.equal(output.includes("Fix: title prefix is not accepted as an acceptance criterion tag:"), true, output);
    assert.equal(output.includes("Fix: Playwright test has no acceptance criterion tag:"), true, output);
    assert.equal(output.includes("Fix: acceptance criterion has no journey: AC1"), true, output);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a recorded criteria file that cannot be read or names no criterion fails coverage instead of passing silently", () => {
  const root = mkdtempSync(join(tmpdir(), "trio-criteria-unreadable-"));
  try {
    assert.deepEqual(acceptanceCoverageProblems(root, root), []);
    for (const text of ["{", "{}", JSON.stringify({ ids: [] }), JSON.stringify({ ids: ["first"] }), "null"]) {
      writeFileSync(join(root, "trio-acceptance.json"), text);
      assert.deepEqual(acceptanceCoverageProblems(root, root), ["Fix: the recorded acceptance criteria file is unreadable or names no criterion, so journeys cannot be checked."], text);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
