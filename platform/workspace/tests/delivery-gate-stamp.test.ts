import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";

import type { ModelProvider } from "../../model-provider/src/index.ts";
import { generateProduct, verifyGeneratedProduct } from "../src/generate.ts";
import { DELIVERY_STAMP_REFUSAL, deliveryStampProblem, readGateStamp, worktreeTreeHash, writeGateStamp } from "../src/gate-stamp.ts";
import { applyReplay, command, fixtureDir, removeClone } from "../../../scripts/replay-builder.ts";
import { createSixthBaseline } from "../../../scripts/replay-sixth-builder.ts";

const baseline = process.env.TRIO_REPLAY_BASELINE ?? "/workspace/trio-v052-work/e2e-single/premise/prepared10";
const provider: ModelProvider = {
  id: "openai-compatible",
  modelId: "stub-engineer",
  async complete() { return ""; },
};
let dir = "";

type Turn = { prompt: string; continuation: boolean };

async function runBuilder(checkout: string, mode: "refuse" | "allow") {
  const evidence = join(dirname(checkout), mode);
  mkdirSync(evidence, { recursive: true });
  const bin = join(evidence, "opencode");
  const script = join(fixtureDir, "scripted-delivery-stamp.cjs");
  writeFileSync(bin, "#!/bin/sh\nexec node " + JSON.stringify(script) + " \"$@\"\n");
  chmodSync(bin, 0o755);
  const values: Record<string, string> = {
    TRIO_BUILDER_DRIVER: "opencode",
    TRIO_OPENCODE_BIN: bin,
    TRIO_STAMP_EVIDENCE: evidence,
    TRIO_STAMP_MODE: mode,
    TRIO_PROVIDER: "openai-compatible",
    TRIO_TEAMS: "truecontact",
    CI: "",
  };
  const previous = new Map(Object.keys(values).map((key) => [key, process.env[key]]));
  Object.assign(process.env, values);
  try {
    const result = await generateProduct({ checkout, team: "truecontact", title: "Update the home page", provider, dataDir: join(evidence, "data"), stack: "nextjs" });
    const record = join(evidence, "turns.jsonl");
    const turns = existsSync(record) ? readFileSync(record, "utf8").trim().split(String.fromCharCode(10)).map((line) => JSON.parse(line) as Turn) : [];
    return { result, turns, evidence };
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

const skip = existsSync(baseline) ? false : "Set TRIO_REPLAY_BASELINE to a product monorepo.";
before(() => {
  if (skip) return;
  dir = createSixthBaseline(baseline);
  command(dir, "git", ["checkout", "-q", "-B", "trio/test-delivery"]);
});
after(() => {
  if (dir) removeClone(dir);
});

test("delivery is refused for attempt 6 without a stamp and the refusal returns to the builder", { skip, timeout: 600000 }, async () => {
  rmSync(join(dir, ".git/trio-gate-pass"), { force: true });
  const { result, turns } = await runBuilder(dir, "refuse");
  assert.equal(result.ok, false, result.detail);
  assert.ok(turns.length >= 2, result.detail);
  assert.match(turns[0]!.prompt, /Delivery requires a passing pnpm run gate/);
  assert.equal(turns[1]!.continuation, true);
  assert.equal(turns[1]!.prompt, DELIVERY_STAMP_REFUSAL);
  assert.equal(turns.some((turn) => turn.prompt.includes("The deterministic gates failed")), false);
  assert.equal(readGateStamp(dir), "");
  assert.ok(result.detail.includes("Delivery refused"), result.detail);
});

test("delivery is allowed after the builder receives a stamp from a passing gate", { skip, timeout: 900000 }, async () => {
  command(dir, "git", ["checkout", "-q", "-B", "trio/test-delivery", "origin/main"]);
  command(dir, "git", ["reset", "--hard", "origin/main"]);
  command(dir, "git", ["clean", "-fd"]);
  rmSync(join(dir, ".git/trio-gate-pass"), { force: true });
  const { result, turns, evidence } = await runBuilder(dir, "allow");
  const detail = existsSync(join(evidence, "passing-builder.log")) ? readFileSync(join(evidence, "passing-builder.log"), "utf8").slice(-6000) : "";
  assert.equal(result.ok, true, result.detail + String.fromCharCode(10) + detail);
  assert.equal(turns.length, 2, result.detail);
  assert.equal(turns[1]!.prompt, DELIVERY_STAMP_REFUSAL);
  assert.notEqual(readGateStamp(dir), "");
  assert.equal(readGateStamp(dir), worktreeTreeHash(dir));
  const changed = join(dir, "apps/truecontact-web/app/page.tsx");
  writeFileSync(changed, readFileSync(changed, "utf8") + String.fromCharCode(10));
  assert.equal(deliveryStampProblem(dir), DELIVERY_STAMP_REFUSAL);
});

test("a forged stamp is harmless because Trio's own gate still rejects attempt 6", { skip, timeout: 600000 }, async () => {
  command(dir, "git", ["checkout", "-q", "-B", "trio/test-delivery", "origin/main"]);
  command(dir, "git", ["reset", "--hard", "origin/main"]);
  command(dir, "git", ["clean", "-fd"]);
  applyReplay(dir, "sixth-094cc77");
  writeGateStamp(dir, worktreeTreeHash(dir));
  assert.equal(deliveryStampProblem(dir), undefined);
  const checked = await verifyGeneratedProduct({ root: dir, title: "Update the home page", issues: "", team: "truecontact" });
  assert.equal(checked.ok, false, checked.out);
  assert.ok(checked.out.includes("statusIndicator"), checked.out.slice(-6000));
});
