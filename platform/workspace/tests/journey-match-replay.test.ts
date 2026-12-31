import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { findJourneyById } from "../src/delivery-proof.ts";
import { attachProductGate } from "../src/product-gate.ts";
import { closeDeliveryWithReason, overlappingDeliveryProblem, recordOpenDelivery } from "../src/delivery-overlap.ts";
import { formatAcceptanceForBuilder, acceptancePlanFromGoal } from "../src/acceptance-ids.ts";

function extract(name: string): string {
  const root = mkdtempSync(join(tmpdir(), "trio-replay-"));
  const extracted = spawnSync("tar", ["-xzf", join(import.meta.dirname, "fixtures", name), "-C", root], { encoding: "utf8" });
  if (extracted.status !== 0) throw new Error(extracted.stderr);
  return root;
}

function linkModules(checkout: string): void {
  const source = join(import.meta.dirname, "../../../node_modules");
  const web = join(checkout, "apps/truecontact-web/node_modules");
  if (!existsSync(web) && existsSync(join(source, "@playwright/test"))) {
    mkdirSync(join(checkout, "apps/truecontact-web"), { recursive: true });
    symlinkSync(source, web, "dir");
  }
}

test("PR 6 replay maps the describe-titled AC1 journey", () => {
  const root = extract("pr6-c5c71d0.tar.gz");
  try {
    const checkout = join(root, "pr6-c5c71d0");
    linkModules(checkout);
    const found = findJourneyById(checkout, "AC1");
    assert.notEqual(found, undefined);
    assert.equal(found?.file, "apps/truecontact-web/tests/home.spec.ts");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("PR 8 replay is refused by the builder gate with the unmapped AC1 message", () => {
  const root = extract("pr8-bc638e6.tar.gz");
  try {
    const checkout = join(root, "pr8-bc638e6");
    linkModules(checkout);
    attachProductGate(checkout, "turborepo");
    spawnSync("git", ["init", "-b", "main"], { cwd: checkout });
    mkdirSync(join(checkout, ".git"), { recursive: true });
    writeFileSync(join(checkout, ".git", "trio-acceptance.json"), JSON.stringify({ ids: ["AC1"] }) + "\n");
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    delete env.TRIO_EVALUATOR;
    const ran = spawnSync(process.execPath, ["scripts/trio-product-gate.mjs"], { cwd: checkout, encoding: "utf8", timeout: 300000, env });
    const output = String(ran.stdout || "") + String(ran.stderr || "");
    assert.notEqual(ran.status, 0, output.slice(-2000));
    assert.equal(output.split("\n").some((line) => line.trim() === "Fix: acceptance criterion has no journey: AC1"), true, output.slice(-2500));
    assert.equal(existsSync(join(checkout, ".git", "trio-gate-pass")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the builder brief states that every journey for ACn carries @ACn", () => {
  const text = formatAcceptanceForBuilder(acceptancePlanFromGoal("Build the product shell", []));
  assert.equal(text.includes("Every journey for ACn carries @ACn on its test or its describe."), true, text);
});

test("a new delivery of the same goal is refused until the earlier one is closed with a reason", () => {
  const teamDir = mkdtempSync(join(tmpdir(), "trio-overlap-"));
  try {
    const goal = "Build the product shell in this monorepo";
    assert.equal(overlappingDeliveryProblem(teamDir, goal), undefined);
    recordOpenDelivery(teamDir, goal, "https://github.com/example/shop/pull/1");
    const refused = overlappingDeliveryProblem(teamDir, goal);
    assert.equal(typeof refused, "string");
    assert.equal(String(refused).includes("still open or unresolved"), true, String(refused));
    assert.equal(closeDeliveryWithReason(teamDir, goal, ""), undefined);
    const closed = closeDeliveryWithReason(teamDir, goal, "superseded: journeys not mapped to AC ids; builder gate now enforces mapping");
    assert.equal(closed?.state, "closed");
    assert.equal(closed?.reason, "superseded: journeys not mapped to AC ids; builder gate now enforces mapping");
    assert.equal(overlappingDeliveryProblem(teamDir, goal), undefined);
  } finally {
    rmSync(teamDir, { recursive: true, force: true });
  }
});
