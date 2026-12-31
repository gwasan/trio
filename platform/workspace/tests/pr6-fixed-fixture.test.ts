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

function productModules(): string | undefined {
  const candidates = [
    process.env.TRIO_PRODUCT_MODULES ?? "",
    process.env.TRIO_LINT_MODULES === undefined ? "" : join(process.env.TRIO_LINT_MODULES, "../../.."),
    "/workspace/trio-v052-work/tmp/gate-compare/full-new",
    "/workspace/trio-v052-work/tmp/pr6-replay",
  ];
  for (const root of candidates) {
    if (root !== "" && existsSync(join(root, "apps/truecontact-web/node_modules/next"))) return root;
  }
  return undefined;
}

function linkTree(checkout: string, modules: string): void {
  for (const rel of ["node_modules", "apps/truecontact-web/node_modules", "apps/truecontact-api/node_modules", "packages/eslint-config/node_modules"]) {
    const source = join(modules, rel);
    const target = join(checkout, rel);
    if (!existsSync(source) || existsSync(target)) continue;
    mkdirSync(dirname(target), { recursive: true });
    cpSync(source, target, { recursive: true });
  }
}

test("a PR 6 fixture with @AC1 on every describe passes lint, the builder gate, and proof", async () => {
  const modules = productModules();
  assert.notEqual(modules, undefined, "Product dependencies are missing. Install the recorded product dependencies before this test.");
  const root = mkdtempSync(join(tmpdir(), "trio-pr6-fixed-"));
  try {
    const extracted = spawnSync("tar", ["-xzf", join(import.meta.dirname, "fixtures/pr6-c5c71d0.tar.gz"), "-C", root], { encoding: "utf8" });
    assert.equal(extracted.status, 0, extracted.stderr);
    const checkout = join(root, "pr6-c5c71d0");
    linkTree(checkout, modules ?? "");
    const file = join(checkout, "apps/truecontact-web/tests/home.spec.ts");
    let text = readFileSync(file, "utf8");
    text = text.replaceAll("test.describe(\"AC1 - Product Shell\", () => {", "test.describe(\"AC1 - Product Shell\", { tag: \"@AC1\" }, () => {");
    text = text.replaceAll("test.describe(\"Mobile viewport - 390px\", () => {", "test.describe(\"Mobile viewport - 390px\", { tag: \"@AC1\" }, () => {");
    text = text.replaceAll("test.describe(\"Desktop viewport - 1280px\", () => {", "test.describe(\"Desktop viewport - 1280px\", { tag: \"@AC1\" }, () => {");
    text = text.replaceAll("test.describe(\"Accessibility\", () => {", "test.describe(\"Accessibility\", { tag: \"@AC1\" }, () => {");
    writeFileSync(file, text);
    assert.equal(text.includes("{ tag: \"@AC1\" }"), true);
    assert.equal((text.match(/tag: \"@AC1\"/g) ?? []).length, 4);
    spawnSync("git", ["init", "-q", "-b", "main"], { cwd: checkout });
    spawnSync("git", ["-C", checkout, "config", "user.email", "proof@example.com"]);
    spawnSync("git", ["-C", checkout, "config", "user.name", "Proof"]);
    writeFileSync(join(checkout, ".git", "trio-acceptance.json"), JSON.stringify({ ids: ["AC1"], browserRequired: true }) + "\n");
    ensurePlaywrightLintRules(checkout);
    attachProductGate(checkout, "turborepo");
    assert.deepEqual(acceptanceCoverageProblems(checkout, join(checkout, ".git")), []);
    assert.deepEqual(journeyTagProblems(checkout, join(checkout, ".git")), []);

    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    delete env.TRIO_EVALUATOR;
    const gate = spawnSync("pnpm", ["run", "gate"], { cwd: checkout, encoding: "utf8", env: { ...env, CI: "true" }, timeout: 300000 });
    const gateOutput = String(gate.stdout ?? "") + String(gate.stderr ?? "");
    assert.equal(gate.status, 0, gateOutput.slice(-3000));

    spawnSync("git", ["-C", checkout, "add", "."]);
    spawnSync("git", ["-C", checkout, "-c", "user.name=Proof", "-c", "user.email=proof@example.com", "commit", "-q", "-m", "fixed pr6"]);
    const commit = spawnSync("git", ["-C", checkout, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
    const teamDir = join(root, "team");
    const placed = join(teamDir, "checkout", "example__web");
    mkdirSync(dirname(placed), { recursive: true });
    cpSync(checkout, placed, { recursive: true });
    const repo: TargetRepo = { name: "web", repo: "example/web", defaultBranch: "main", role: "frontend" };
    const proof = await captureDeliveryProof({ teamDir, commit, criteria: ["AC1"], repos: [repo] });
    assert.equal(proof.ok, true, proof.detail);
    const evidence = process.env.TRIO_TAG_EVIDENCE_DIR;
    if (evidence !== undefined) {
      mkdirSync(evidence, { recursive: true });
      writeFileSync(join(evidence, "pr6-fixed.txt"), ["PR 6 fixed fixture with @AC1 on every describe", "Coverage: PASS", "Journey tags: PASS", "Builder gate: PASS", "Proof: PASS", proof.detail, ""].join("\n"));
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
