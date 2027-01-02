import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { acceptancePlanFromStoredPlan } from "../src/acceptance-ids.ts";
import { captureDeliveryProof, findJourneyById } from "../src/delivery-proof.ts";
import { draftEngineeringBrief } from "../src/planning.ts";
import { indexRepository } from "../src/repo-index.ts";


function teamWithFixture(): string {
  const teamDir = mkdtempSync(join(tmpdir(), "trio-pr3-"));
  const checkout = join(teamDir, "checkout", "gwasan__trio-demo-monorepo");
  cpSync(fixture, checkout, { recursive: true });
  return teamDir;
}

const fixtureRoot = mkdtempSync(join(tmpdir(), "trio-pr3-fixture-"));
const extracted = spawnSync("tar", ["-xzf", join(import.meta.dirname, "fixtures", "pr3-651910f.tar.gz"), "-C", fixtureRoot], { encoding: "utf8" });
if (extracted.status !== 0) throw new Error(extracted.stderr);
const fixture = join(fixtureRoot, "pr3-651910f");

test("PR 3 recorded proof failed because boilerplate criteria had no journey", () => {
  const blocks = JSON.parse(readFileSync(join(fixture, ".trio-recorded", "blocks.json"), "utf8")) as { kind: string; payload: { detail?: string; criteria?: string[] } }[];
  const proof = blocks.find((item) => item.kind === "proof");
  assert.ok(proof);
  assert.match(proof.payload.detail ?? "", /acceptance criterion has no journey: The change fulfills this human goal/);
  assert.equal(proof.payload.criteria?.length, 7);
  assert.equal(findJourneyById(fixture, "AC1"), undefined);
});

test("PR 3 under acceptance ids fails for missing AC1 and lists excluded plan checks", async () => {
  const blocks = JSON.parse(readFileSync(join(fixture, ".trio-recorded", "blocks.json"), "utf8")) as { kind: string; payload: Record<string, unknown> }[];
  const plan = blocks.find((item) => item.kind === "plan");
  assert.ok(plan);
  const acceptance = acceptancePlanFromStoredPlan(plan.payload);
  assert.equal(acceptance.userFacing[0]?.id, "AC1");
  assert.equal(acceptance.userFacing[0]?.userFacing, true);
  assert.equal(acceptance.excluded.length, 7);
  const teamDir = teamWithFixture();
  const result = await captureDeliveryProof({
    teamDir,
    commit: "651910ffa7c3b4db02a053349811d98e4457001b",
    criteria: acceptance.userFacing.map((item) => item.id),
    acceptance,
    repos: [{ name: "app", repo: "gwasan/trio-demo-monorepo", defaultBranch: "main", role: "fullstack" }],
  });
  assert.equal(result.ok, false, result.detail);
  assert.match(result.detail, /acceptance criterion has no journey: AC1/);
  for (const item of acceptance.excluded) {
    assert.equal(result.detail.includes(item.text), true, item.text);
    assert.equal(result.detail.includes(item.reason), true);
  }
});

test("a user-facing criterion with no tagged journey fails proof", async () => {
  const brief = draftEngineeringBrief({
    request: "Show the home page result",
    index: indexRepository(fixture),
  });
  assert.equal(brief.acceptance.userFacing.length, 1);
  assert.match(brief.briefText, /AC1:/);
  assert.match(brief.briefText, /tag: "@AC1"/);
  const teamDir = teamWithFixture();
  const result = await captureDeliveryProof({
    teamDir,
    commit: "651910ffa7c3b4db02a053349811d98e4457001b",
    criteria: ["AC1"],
    acceptance: brief.acceptance,
    repos: [{ name: "app", repo: "gwasan/trio-demo-monorepo", defaultBranch: "main", role: "fullstack" }],
  });
  assert.equal(result.ok, false);
  assert.match(result.detail, /acceptance criterion has no journey: AC1/);
});
