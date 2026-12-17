import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import fc from "fast-check";

import { loadConfig } from "../src/config.js";
import { ScriptedBedrockClient } from "../src/model/fake-client.js";
import { createProviderRegistry } from "../src/model/registry.js";
import type { ConverseResponse } from "../src/model/types.js";

const SEED = 20261216;
const RUNS = 100;
const region = "ap-southeast-2";

function baseYaml(provider: string, providers = ""): string {
  return `
version: 1
environment: free-box
bedrock: { region: ap-southeast-2, mode: fake, profile: gday }
agents:
  chief_of_staff:
    framework: google-adk
    model_ladder:
      - { provider: ${provider}, name: local-model, input_per_million: 1, output_per_million: 0 }
    step_up_after_failures: 1
    max_tokens: 32
  engineer:
    framework: openhands
    model_ladder:
      - { provider: bedrock, name: "qwen.qwen3-coder-30b-a3b-v1:0", input_per_million: 0.15, output_per_million: 0.6 }
    step_up_after_failures: 1
    max_tokens: 32
  tester:
    framework: playwright
    model_ladder:
      - { provider: bedrock, name: "openai.gpt-oss-20b-1:0", input_per_million: 0.07, output_per_million: 0.3 }
    step_up_after_failures: 1
    max_tokens: 32
memory: { backend: sqlite }
state_machine: { retry_limit: 2 }
github: { webhook_secret: env:TRIO_GITHUB_WEBHOOK_SECRET }
${providers}
`;
}

function answered(): ConverseResponse {
  return {
    stopReason: "end_turn",
    output: { message: { role: "assistant", content: [{ text: "bedrock" }] } },
    usage: { inputTokens: 1, outputTokens: 0 },
  };
}

type Sample = { id: string; register: boolean };

async function providerBehaviour(sample: Sample): Promise<boolean> {
  const id = `nope-${sample.id}`;
  const directory = mkdtempSync(path.join(tmpdir(), "trio-provider-"));
  const calls = path.join(directory, "calls.txt");
  try {
    writeFileSync(
      path.join(directory, "adapter.mjs"),
      `import { appendFileSync } from "node:fs";
export function createProvider() {
  return { async converse() {
    appendFileSync(${JSON.stringify(calls)}, "1");
    return { stopReason: "end_turn", output: { message: { role: "assistant", content: [{ text: "ok" }] } }, usage: { inputTokens: 1, outputTokens: 0 } };
  } };
}
`,
    );
    mkdirSync(path.join(directory, "teams", "payments"), { recursive: true });
    writeFileSync(path.join(directory, "teams", "payments", "team.yaml"), "team: payments\n");
    if (!sample.register) {
      writeFileSync(path.join(directory, "base.yaml"), baseYaml(id));
      try {
        loadConfig(directory, "payments");
        return false;
      } catch (error) {
        const message = error instanceof Error ? error.message : "";
        return message.includes("Unknown provider") && !message.includes(id);
      }
    }
    writeFileSync(
      path.join(directory, "base.yaml"),
      baseYaml(id, `providers:\n  ${id}:\n    adapter: ./adapter.mjs\n`),
    );
    const config = loadConfig(directory, "payments");
    const registry = await createProviderRegistry(config, {
      configDir: directory,
      bedrock: () => new ScriptedBedrockClient(() => answered()),
    });
    const client = registry.get(id);
    if (!client) return false;
    const response = await client.converse({
      modelId: "local-model",
      provider: id,
      region,
      messages: [{ role: "user", content: [{ text: "ping" }] }],
    });
    const block = response.output.message.content[0];
    const text = block && "text" in block ? block.text : "";
    return text === "ok" && readFileSync(calls, "utf8") === "1" && !config.webhookSecretEnv.includes(id);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test("a registered adapter loads and is called, and an unregistered provider is rejected", async () => {
  assert.equal(SEED, 20261216);
  assert.ok(RUNS >= 100);
  const arbitrary = fc.record({
    id: fc.string({ minLength: 1, maxLength: 6, unit: fc.constantFrom(..."abc") }),
    register: fc.boolean(),
  });
  await fc.assert(fc.asyncProperty(arbitrary, (sample) => providerBehaviour(sample)), { seed: SEED, numRuns: RUNS });
  const slipped = await fc.check(fc.asyncProperty(arbitrary, async (sample) => !sample.register), {
    seed: SEED,
    numRuns: RUNS,
  });
  assert.equal(slipped.failed, true);
  assert.deepEqual(slipped.counterexample, [{ id: "a", register: true }]);
});
