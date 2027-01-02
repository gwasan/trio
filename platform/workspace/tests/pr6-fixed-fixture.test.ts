import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { acceptanceCoverageProblems, journeyTagProblems } from "../src/journey-match.ts";
import { attachProductGate } from "../src/product-gate.ts";
import { ensurePlaywrightLintRules } from "../src/scaffold-prepare.ts";
import { captureDeliveryProof } from "../src/delivery-proof.ts";
import type { TargetRepo } from "../src/schema.ts";
import { linkBrowserCheckers } from "./fixture-browser-checkers.ts";
import { loadLintModule } from "./fixture-lint-modules.ts";
import { recordedCheckout, recordedCommits } from "./recorded-baseline.ts";

function productModules(): string | undefined {
  const candidates = [
    process.env.TRIO_PRODUCT_MODULES ?? "",
    process.env.TRIO_LINT_MODULES === undefined ? "" : join(process.env.TRIO_LINT_MODULES, "../../.."),
    recordedCheckout(recordedCommits.prepared6, true),
  ];
  for (const root of candidates) {
    if (root !== "" && existsSync(join(root, "apps/truecontact-web/node_modules/next"))) return root;
  }
  return undefined;
}

function lintModules(modulesRoot: string, name: string): string {
  const roots = [
    process.env.TRIO_LINT_MODULES ?? "",
    join(modulesRoot, "packages/eslint-config/node_modules"),
    join(import.meta.dirname, "../../../node_modules"),
  ].filter(Boolean);
  for (const root of roots) {
    if (existsSync(join(root, name, "package.json"))) return join(root, name);
  }
  throw new Error("Missing lint module: " + name);
}

test("a PR 6 fixture with @AC1 on every describe passes lint, the builder gate, and proof", async () => {
  const modules = productModules();
  assert.notEqual(modules, undefined, "Product dependencies are missing. Install the recorded product dependencies before this test.");
  const modulesRoot = modules ?? "";
  const root = mkdtempSync(join(tmpdir(), "trio-pr6-fixed-"));
  try {
    const teamDir = join(root, "team");
    const checkout = join(teamDir, "checkout", "example__web");
    mkdirSync(checkout, { recursive: true });
    const extracted = spawnSync("tar", ["-xzf", join(import.meta.dirname, "fixtures/pr6-c5c71d0.tar.gz"), "--strip-components=1", "-C", checkout], { encoding: "utf8" });
    assert.equal(extracted.status, 0, extracted.stderr);

    for (const rel of ["node_modules", "apps/truecontact-web/node_modules", "apps/truecontact-api/node_modules", "packages/eslint-config/node_modules", "packages/truecontact-contracts/node_modules", "packages/ui/node_modules"]) {
      const source = join(modulesRoot, rel);
      const target = join(checkout, rel);
      if (!existsSync(source) || existsSync(target)) continue;
      mkdirSync(dirname(target), { recursive: true });
      cpSync(source, target, { recursive: true, verbatimSymlinks: true });
    }
    linkBrowserCheckers(join(checkout, "apps/truecontact-web"));
    for (const app of ["apps/truecontact-web", "apps/truecontact-api"]) {
      const linkDir = join(checkout, app, "node_modules/@repo");
      const linkPath = join(linkDir, "truecontact-contracts");
      if (existsSync(linkDir) && !existsSync(linkPath)) symlinkSync("../../../../packages/truecontact-contracts", linkPath);
    }

    const file = join(checkout, "apps/truecontact-web/tests/home.spec.ts");
    let text = readFileSync(file, "utf8");
    text = text.replaceAll('test.describe("AC1 - Product Shell", () => {', 'test.describe("AC1 - Product Shell", { tag: "@AC1" }, () => {');
    text = text.replaceAll('test.describe("Mobile viewport - 390px", () => {', 'test.describe("Mobile viewport - 390px", { tag: "@AC1" }, () => {');
    text = text.replaceAll('test.describe("Desktop viewport - 1280px", () => {', 'test.describe("Desktop viewport - 1280px", { tag: "@AC1" }, () => {');
    text = text.replaceAll('test.describe("Accessibility", () => {', 'test.describe("Accessibility", { tag: "@AC1" }, () => {');
    writeFileSync(file, text);
    assert.equal((text.match(/tag: "@AC1"/g) ?? []).length, 4);
    const cssFile = join(checkout, "apps/truecontact-web/app/globals.css");
    if (existsSync(cssFile)) writeFileSync(cssFile, readFileSync(cssFile, "utf8").replaceAll("#16a34a", "#166534"));

    assert.equal(spawnSync("git", ["init", "-q", "-b", "main"], { cwd: checkout }).status, 0);
    assert.equal(spawnSync("git", ["-C", checkout, "config", "user.email", "proof@example.com"]).status, 0);
    assert.equal(spawnSync("git", ["-C", checkout, "config", "user.name", "Proof"]).status, 0);
    writeFileSync(join(checkout, ".git", "trio-acceptance.json"), JSON.stringify({ ids: ["AC1"], browserRequired: true }) + "\n");
    const wsFile = join(checkout, "pnpm-workspace.yaml");
    if (existsSync(wsFile)) writeFileSync(wsFile, readFileSync(wsFile, "utf8").trimEnd() + "\nverifyDepsBeforeRun: false\n");
    ensurePlaywrightLintRules(checkout);
    const pluginTarget = join(checkout, "packages/eslint-config/node_modules/eslint-plugin-playwright");
    if (!existsSync(pluginTarget)) {
      mkdirSync(dirname(pluginTarget), { recursive: true });
      symlinkSync(join(import.meta.dirname, "../../../node_modules/eslint-plugin-playwright"), pluginTarget, "dir");
    }
    attachProductGate(checkout, "turborepo");

    const configText = readFileSync(join(checkout, "packages/eslint-config/next.js"), "utf8");
    const start = configText.indexOf("export const trioPlaywrightLint = {");
    const end = configText.indexOf("\n};", start);
    assert.equal(start >= 0 && end > start, true);
    const eslintPath = lintModules(modulesRoot, "eslint");
    const pluginPath = lintModules(modulesRoot, "eslint-plugin-playwright");
    const parserPath = lintModules(modulesRoot, "@babel/eslint-parser");
    const presetPath = lintModules(modulesRoot, "@babel/preset-typescript");
    const eslint = (await loadLintModule(eslintPath)) as { Linter: new (options: { configType: string }) => { verify(code: string, config: unknown, options: { filename: string }): { ruleId: string | null; message: string; line: number; severity: number }[] } };
    const pluginModule = (await loadLintModule(pluginPath)) as { default?: unknown; rules?: unknown };
    const playwright = pluginModule.rules === undefined ? pluginModule.default : pluginModule;
    const parserModule = (await loadLintModule(parserPath)) as { default?: unknown; parseForESLint?: unknown };
    const parser = parserModule.parseForESLint === undefined ? parserModule.default : parserModule;
    const block = configText.slice(start + "export const trioPlaywrightLint = ".length, end + 2);
    const generated = new Function("playwright", "return (" + block + ");")(playwright) as Record<string, unknown>;
    const linter = new eslint.Linter({ configType: "flat" });
    const lintMessages = linter.verify(text, [{
      ...generated,
      languageOptions: {
        parser,
        parserOptions: { requireConfigFile: false, babelOptions: { presets: [presetPath] } },
      },
    }], { filename: "tests/home.spec.ts" }).filter((m) =>
      m.ruleId === null || m.ruleId === "playwright/require-tags" || m.ruleId === "playwright/valid-test-tags");
    assert.deepEqual(lintMessages, []);

    assert.deepEqual(acceptanceCoverageProblems(checkout, join(checkout, ".git")), []);
    assert.deepEqual(journeyTagProblems(checkout, join(checkout, ".git")), []);

    const env: NodeJS.ProcessEnv = { ...process.env, npm_config_verify_deps_before_run: "false", PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN: "false" };
    delete env.NODE_TEST_CONTEXT;
    delete env.TRIO_EVALUATOR;
    const gate = spawnSync(process.execPath, ["scripts/trio-product-gate.mjs"], { cwd: checkout, encoding: "utf8", env, timeout: 300000 });
    const gateOutput = String(gate.stdout ?? "") + String(gate.stderr ?? "");
    assert.equal(gate.status, 0, gateOutput.slice(-3000));

    assert.equal(spawnSync("git", ["-C", checkout, "add", "."]).status, 0);
    assert.equal(spawnSync("git", ["-C", checkout, "-c", "user.name=Proof", "-c", "user.email=proof@example.com", "commit", "-q", "-m", "fixed pr6"]).status, 0);
    const commit = spawnSync("git", ["-C", checkout, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
    const repo: TargetRepo = { name: "web", repo: "example/web", defaultBranch: "main", role: "frontend" };
    const proof = await captureDeliveryProof({ teamDir, commit, criteria: ["AC1"], repos: [repo] });
    assert.equal(proof.ok, true, proof.detail);
    const evidence = process.env.TRIO_TAG_EVIDENCE_DIR;
    if (evidence !== undefined) {
      mkdirSync(evidence, { recursive: true });
      writeFileSync(join(evidence, "pr6-fixed.txt"), [
        "PR 6 fixed fixture with @AC1 on every describe",
        "ESLint: PASS",
        "Coverage: PASS",
        "Journey tags: PASS",
        "Builder gate: PASS",
        "Proof: PASS",
        proof.detail,
        "",
      ].join("\n"));
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
