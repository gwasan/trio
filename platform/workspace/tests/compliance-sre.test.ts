import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { openTeamStore } from "../../team-store/src/index.ts";
import type { ModelProvider } from "../../model-provider/src/index.ts";
import { DEFAULT_BOTS, defaultBotsFor } from "../src/bots.ts";
import { handleChat, snapshot } from "../src/engine.ts";
import { loadProductPolicy, policyWeakeningProblems } from "../src/policy.ts";

test("each team gets a dormant Compliance and Site Reliability bot by default", () => {
  const bot = DEFAULT_BOTS.find((item) => item.id === "compliance-sre");
  assert.ok(bot !== undefined);
  assert.match(bot.role, /Compliance/);
  assert.match(bot.role, /Reliability|SRE/i);
  assert.equal(bot.triggers.includes("chat"), false);
  assert.equal(bot.triggers.some((trigger) => /gate|release|deploy|alert/.test(trigger)), true);
  assert.match(bot.limits, /Quality Assurance|functional/i);
  assert.match(bot.skills, /security|container|audit|reliab/i);
  const enabled = defaultBotsFor({ complianceSre: true });
  assert.equal(enabled.some((item) => item.id === "compliance-sre"), true);
  const disabled = defaultBotsFor({ complianceSre: false });
  assert.equal(disabled.some((item) => item.id === "compliance-sre"), false);
});

test("compliance-sre stays dormant and spends no model tokens during normal feature chat", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "trio-sre-dormant-"));
  const store = openTeamStore({ team: "lookup", dataDir });
  let calls = 0;
  const provider: ModelProvider = {
    id: "openai-compatible",
    modelId: "stub-sre",
    async complete() {
      calls += 1;
      return "should not run";
    },
  };
  try {
    const ctx = {
      team: "lookup",
      store,
      targetRepos: [{ name: "shop", repo: "example/shop", defaultBranch: "main" }],
      provider,
    };
    snapshot(ctx);
    await handleChat(ctx, "compliance-sre", "Add a receipt note on the fare");
    assert.equal(calls, 0);
    assert.equal(store.listUsage().length, 0);
    const reply = store.listMessages("compliance-sre").find((message) => message.role === "assistant");
    assert.match(reply?.text ?? "", /dormant|event/i);
  } finally {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("squads cannot weaken org policy baselines in trio.config.yaml", () => {
  const baseline = loadProductPolicy(`
policy:
  comments: strict
  secret_scan: true
  dockerfile: true
  health_boot: true
`);
  assert.equal(baseline.policy.comments, "strict");
  const weakened = policyWeakeningProblems(
    baseline,
    loadProductPolicy(`
policy:
  comments: "off"
  secret_scan: false
  dockerfile: true
  health_boot: true
`),
  );
  assert.equal(weakened.length > 0, true);
  assert.match(weakened.join("\n"), /weaken|baseline|policy/i);
  const stricter = policyWeakeningProblems(
    baseline,
    loadProductPolicy(`
policy:
  comments: strict
  secret_scan: true
  dockerfile: true
  health_boot: true
  extra_checks:
    - mutation
`),
  );
  assert.deepEqual(stricter, []);
});

test("compliance_sre false keeps the bot off the team snapshot", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "trio-sre-off-"));
  const store = openTeamStore({ team: "lookup", dataDir });
  const configRoot = mkdtempSync(join(tmpdir(), "trio-sre-off-config-"));
  try {
    writeFileSync(join(configRoot, "trio.config.yaml"), "compliance_sre: false\n");
    const ctx = {
      team: "lookup",
      store,
      targetRepos: [{ name: "shop", repo: "example/shop", defaultBranch: "main" }],
      configRoot,
    };
    const snap = snapshot(ctx);
    assert.equal(snap.bots.some((bot) => bot.id === "compliance-sre"), false);
    assert.equal(snap.defaultBots.some((bot) => bot.id === "compliance-sre"), false);
    await assert.rejects(() => handleChat(ctx, "compliance-sre", "release"), /not in this team/);
  } finally {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(configRoot, { recursive: true, force: true });
  }
});

test("quality_tools toggles and compliance_sre parse from trio.config.yaml", () => {
  const loaded = loadProductPolicy(`
compliance_sre: false
quality_tools:
  coverage: true
  dependency_audit: true
  container_scan: false
  load_smoke: true
  otel: true
`);
  assert.equal(loaded.complianceSre, false);
  assert.equal(loaded.qualityTools.coverage, true);
  assert.equal(loaded.qualityTools.dependency_audit, true);
  assert.equal(loaded.qualityTools.container_scan, false);
  assert.equal(loaded.qualityTools.load_smoke, true);
  assert.equal(loaded.qualityTools.otel, true);
  const defaults = loadProductPolicy("app: demo\n");
  assert.equal(defaults.complianceSre, true);
  assert.equal(defaults.qualityTools.coverage, false);
});

test("quality tool toggles are written into the generated product workflow", async () => {
  const { attachProductGate } = await import("../src/product-gate.ts");
  const checkout = mkdtempSync(join(tmpdir(), "trio-quality-tools-"));
  try {
    writeFileSync(
      join(checkout, "trio.config.yaml"),
      "quality_tools:\n  coverage: true\n  dependency_audit: true\n  container_scan: true\n  load_smoke: true\n  otel: true\n",
    );
    writeFileSync(join(checkout, "package.json"), `${JSON.stringify({ scripts: { test: "node --test" } }, null, 2)}\n`);
    attachProductGate(checkout);
    const workflow = (await import("node:fs")).readFileSync(join(checkout, ".github/workflows/trio-product-gate.yml"), "utf8");
    assert.match(workflow, /coverage/);
    assert.match(workflow, /dependency_audit|npm audit|audit/);
    assert.match(workflow, /container_scan|docker/);
    assert.match(workflow, /load_smoke|load/);
    assert.match(workflow, /otel|OpenTelemetry|opentelemetry/i);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});
