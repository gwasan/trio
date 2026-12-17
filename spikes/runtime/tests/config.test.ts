import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { loadConfig } from "../src/config.js";

const configDir = fileURLToPath(new URL("../../config", import.meta.url));

test("loads the spike configuration: Sydney, fake Bedrock, retry limit 2, per-agent ladders", () => {
  const payments = loadConfig(configDir, "payments");
  assert.equal(payments.region, "ap-southeast-2");
  assert.equal(payments.bedrockMode, "fake");
  assert.equal(payments.bedrockProfile, "gday");
  assert.equal(payments.retryLimit, 2);
  assert.equal(payments.webhookSecretEnv, "TRIO_GITHUB_WEBHOOK_SECRET");
  assert.equal(payments.agents.chief_of_staff.framework, "google-adk");
  const approved = [
    "openai.gpt-oss-20b-1:0",
    "qwen.qwen3-coder-30b-a3b-v1:0",
    "openai.gpt-oss-120b-1:0",
  ];
  assert.deepEqual(payments.agents.chief_of_staff.modelLadder.map((rung) => rung.name), approved);
  assert.deepEqual(payments.agents.engineer.modelLadder.map((rung) => rung.name), approved);
  assert.deepEqual(payments.agents.tester.modelLadder.map((rung) => rung.name), approved);
  assert.equal(
    JSON.stringify(payments.agents).includes("qwen.qwen3-coder-480b-a3b-v1:0"),
    false,
  );
  assert.equal(payments.agents.engineer.stepUpAfterFailures, 1);
  assert.deepEqual(payments.modelRetry, { attempts: 3, backoffMs: 100, onOutage: "next_rung" });
  assert.deepEqual(payments.routines, [{ name: "morning-check", schedule: "0 3 * * *", says: "Morning check is due." }]);

  const orders = loadConfig(configDir, "orders");
  assert.deepEqual(orders.routines, [{ name: "order-sweep", schedule: "0 3 * * *", says: "Order sweep is due." }]);
  assert.equal(orders.agents.engineer.modelLadder[0]?.name, payments.agents.engineer.modelLadder[0]?.name);
});

test("rejects an overlay that changes the state machine, a raw secret, or an unknown key", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "trio-config-"));
  writeFileSync(
    path.join(directory, "base.yaml"),
    `
version: 1
environment: free-box
bedrock: { region: ap-southeast-2, mode: fake, profile: gday }
agents:
  chief_of_staff:
    framework: google-adk
    model_ladder:
      - { provider: bedrock, name: openai.gpt-oss-20b-1:0 }
    step_up_after_failures: 1
  engineer:
    framework: openhands
    model_ladder:
      - { provider: bedrock, name: qwen.qwen3-coder-30b-a3b-v1:0 }
    step_up_after_failures: 1
  tester:
    framework: playwright
    model_ladder:
      - { provider: bedrock, name: openai.gpt-oss-20b-1:0 }
    step_up_after_failures: 1
memory: { backend: sqlite }
state_machine: { retry_limit: 2 }
github: { webhook_secret: env:TRIO_GITHUB_WEBHOOK_SECRET }
`,
  );
  const teamDir = path.join(directory, "teams", "payments");
  mkdirSync(teamDir, { recursive: true });
  writeFileSync(path.join(teamDir, "team.yaml"), "team: payments\nstate_machine: { retry_limit: 0 }\n");
  assert.throws(() => loadConfig(directory, "payments"), (error: unknown) => {
    const message = error instanceof Error ? `${error.message}\n${error.stack ?? ""}` : String(error);
    return /unknown key #\d+ under the document/.test(message) && !message.includes("state_machine");
  });

  writeFileSync(path.join(teamDir, "team.yaml"), "team: payments\npassword: hunter2\n");
  assert.throws(() => loadConfig(directory, "payments"), /raw secret/);

  writeFileSync(
    path.join(teamDir, "team.yaml"),
    `
team: payments
agents:
  engineer:
    model_ladder:
      - { provider: bedrock, name: qwen.qwen3-coder-480b-a35b-v1:0 }
    step_up_after_failures: 2
`,
  );
  const overlaid = loadConfig(directory, "payments");
  assert.deepEqual(
    overlaid.agents.engineer.modelLadder.map((rung) => rung.name),
    ["qwen.qwen3-coder-480b-a35b-v1:0"],
  );
  assert.equal(overlaid.agents.engineer.stepUpAfterFailures, 2);
  assert.equal(overlaid.agents.engineer.framework, "openhands");
  assert.equal(overlaid.retryLimit, 2);

  writeFileSync(
    path.join(teamDir, "team.yaml"),
    "team: payments\nendpoint: https://openrouter.ai/api/v1\n",
  );
  assert.throws(() => loadConfig(directory, "payments"), (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    return (
      /unknown key #\d+ under the document/.test(message) &&
      !message.includes("endpoint") &&
      !message.includes("openrouter")
    );
  });
});

test("a routine whose cron is out of range is refused, and a monthly schedule is kept", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "trio-routine-"));
  writeFileSync(
    path.join(directory, "base.yaml"),
    `
version: 1
environment: free-box
bedrock: { region: ap-southeast-2, mode: fake, profile: gday }
agents:
  chief_of_staff:
    framework: google-adk
    model_ladder:
      - { provider: bedrock, name: openai.gpt-oss-20b-1:0 }
    step_up_after_failures: 1
  engineer:
    framework: openhands
    model_ladder:
      - { provider: bedrock, name: openai.gpt-oss-20b-1:0 }
    step_up_after_failures: 1
  tester:
    framework: playwright
    model_ladder:
      - { provider: bedrock, name: openai.gpt-oss-20b-1:0 }
    step_up_after_failures: 1
memory: { backend: sqlite }
state_machine: { retry_limit: 2 }
github: { webhook_secret: env:TRIO_GITHUB_WEBHOOK_SECRET }
`,
  );
  const teamDir = path.join(directory, "teams", "payments");
  mkdirSync(teamDir, { recursive: true });
  writeFileSync(path.join(teamDir, "team.yaml"), "team: payments\nroutines:\n  - { name: huge, schedule: \"99 99 * * *\", says: \"Nope.\" }\n");
  assert.throws(() => loadConfig(directory, "payments"), /Fix:/);

  writeFileSync(path.join(teamDir, "team.yaml"), "team: payments\nroutines:\n  - { name: monthly, schedule: \"0 0 1 * *\", says: \"Month is due.\" }\n");
  assert.deepEqual(loadConfig(directory, "payments").routines, [{ name: "monthly", schedule: "0 0 1 * *", says: "Month is due." }]);
});

test("loadConfig does not print a planted config value", () => {
  const planted = "sk-PLANTED-123456";
  const directory = mkdtempSync(path.join(tmpdir(), "trio-hidden-"));
  writeFileSync(
    path.join(directory, "base.yaml"),
    `
version: 1
environment: free-box
bedrock: { region: ap-southeast-2, mode: fake, profile: gday }
agents:
  chief_of_staff:
    framework: google-adk
    model_ladder:
      - { provider: bedrock, name: openai.gpt-oss-20b-1:0 }
    step_up_after_failures: 1
  engineer:
    framework: openhands
    model_ladder:
      - { provider: bedrock, name: openai.gpt-oss-20b-1:0 }
    step_up_after_failures: 1
  tester:
    framework: playwright
    model_ladder:
      - { provider: bedrock, name: openai.gpt-oss-20b-1:0 }
    step_up_after_failures: 1
memory: { backend: sqlite }
state_machine: { retry_limit: 2 }
github: { webhook_secret: env:TRIO_GITHUB_WEBHOOK_SECRET }
`,
  );
  const teamDir = path.join(directory, "teams", "payments");
  mkdirSync(teamDir, { recursive: true });
  const hidden = (body: string) => {
    writeFileSync(path.join(teamDir, "team.yaml"), body);
    assert.throws(
      () => loadConfig(directory, "payments"),
      (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        assert.equal(message.includes(planted), false, message);
        assert.equal(message.includes(ordinary), false, message);
        return true;
      },
    );
  };
  const ordinary = "qa-planted-ordinary-9c1";
  hidden(`team: ${planted}\n`);
  hidden(`team: ${ordinary}\n`);
  hidden(`team: payments\nroutines:\n  - { name: ${planted}, every_minutes: 0 }\n`);
  hidden(`team: payments\nroutines:\n  - { name: ${ordinary}, every_minutes: 0 }\n`);
  hidden(`team: payments\nLOG_LEVEL: ${planted}\n`);
  hidden(`team: payments\nLOG_LEVEL: ${ordinary}\n`);
  assert.throws(
    () => loadConfig(directory, planted),
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      assert.equal(message.includes(planted), false, message);
      return true;
    },
  );
});

test("the spec gives every agent the approved ladder and allows the 480b id only as an overlay", () => {
  const spec = readFileSync(
    fileURLToPath(new URL("../../../../specs/platform/2026-12-16-prototype-design.md", import.meta.url)),
    "utf8",
  );
  const section7 = spec.split("## 8.")[0]?.split("## 7.")[1] ?? "";
  const section14 = spec.split("## 15.")[0]?.split("## 14.")[1] ?? "";
  assert.match(
    section7,
    /Every agent uses the approved ladder: `openai\.gpt-oss-20b-1:0`, then `qwen\.qwen3-coder-30b-a3b-v1:0`, then `openai\.gpt-oss-120b-1:0`\./,
  );
  assert.match(
    section14,
    /Every agent uses one approved ladder, cheapest first: `openai\.gpt-oss-20b-1:0`, then `qwen\.qwen3-coder-30b-a3b-v1:0`, then `openai\.gpt-oss-120b-1:0`\./,
  );
  for (const section of [section7, section14]) {
    assert.match(section, /qwen\.qwen3-coder-480b-a35b-v1:0` is allowed only as an overlay/);
  }
});
