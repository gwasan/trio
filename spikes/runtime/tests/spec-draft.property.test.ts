import assert from "node:assert/strict";
import { test } from "node:test";

import { ConverseCommand, type ConverseCommandOutput } from "@aws-sdk/client-bedrock-runtime";
import fc from "fast-check";

import { AwsBedrockConverseClient } from "../src/model/aws-client.js";
import { validateChecks } from "../src/work-item.js";

const SEED = 20261216;
const RUNS = 100;
const region = "ap-southeast-2";
const letters = fc.constantFrom(..."abcdefghij");

test("a .py or missing check path says a .test.ts path is required", () => {
  assert.equal(SEED, 20261216);
  assert.ok(RUNS >= 100);
  const arbitrary = fc.record({
    number: fc.integer({ min: 1, max: 9 }),
    name: fc.string({ minLength: 1, maxLength: 8, unit: letters }),
    missing: fc.boolean(),
  });
  const required = "A .test.ts path is required (not .py or missing).";
  fc.assert(
    fc.property(arbitrary, (sample) => {
      const testPath = sample.missing ? "" : `apps/payments/api/tests/${sample.name}.py`;
      try {
        validateChecks([{ number: sample.number, says: "returns the refund", test: testPath }]);
        return false;
      } catch (error) {
        const message = error instanceof Error ? error.message : "";
        return (
          message === `Acceptance check ${sample.number} needs a TypeScript test path ending in .test.ts. ${required}` &&
          !message.includes("has no test path")
        );
      }
    }),
    { seed: SEED, numRuns: RUNS },
  );
  const slipped = fc.check(
    fc.property(arbitrary, (sample) => {
      const testPath = sample.missing ? "" : `apps/payments/api/tests/${sample.name}.py`;
      try {
        validateChecks([{ number: sample.number, says: "returns the refund", test: testPath }]);
        return true;
      } catch (error) {
        const message = error instanceof Error ? error.message : "";
        return message === `Acceptance check ${sample.number} has no test path`;
      }
    }),
    { seed: SEED, numRuns: RUNS },
  );
  assert.equal(slipped.failed, true);
  assert.deepEqual(slipped.counterexample, [{ number: 1, name: "a", missing: false }]);
});

test("openai.gpt-oss models are not sent outputConfig.effort", async () => {
  assert.equal(SEED, 20261216);
  assert.ok(RUNS >= 100);
  const arbitrary = fc.string({ minLength: 1, maxLength: 8, unit: letters });
  await fc.assert(
    fc.asyncProperty(arbitrary, async (suffix) => {
      const sent: ConverseCommand[] = [];
      const client = new AwsBedrockConverseClient({
        region,
        createSdk: () => ({
          async send(command: ConverseCommand): Promise<ConverseCommandOutput> {
            sent.push(command);
            return {
              $metadata: {},
              stopReason: "end_turn",
              output: { message: { role: "assistant", content: [{ text: "Drafted." }] } },
              usage: { inputTokens: 1, outputTokens: 1 },
            } as ConverseCommandOutput;
          },
        }),
      });
      await client.converse({
        modelId: `openai.gpt-oss-${suffix}`,
        region,
        messages: [{ role: "user", content: [{ text: "Draft the spec." }] }],
      });
      client.destroy();
      return sent.length === 1 && sent[0]?.input.outputConfig === undefined && sent[0]?.input.modelId === `openai.gpt-oss-${suffix}`;
    }),
    { seed: SEED, numRuns: RUNS },
  );
  const slipped = await fc.check(
    fc.asyncProperty(arbitrary, async (suffix) => {
      const sent: ConverseCommand[] = [];
      const client = new AwsBedrockConverseClient({
        region,
        createSdk: () => ({
          async send(command: ConverseCommand): Promise<ConverseCommandOutput> {
            sent.push(command);
            return {
              $metadata: {},
              stopReason: "end_turn",
              output: { message: { role: "assistant", content: [{ text: "Drafted." }] } },
              usage: { inputTokens: 1, outputTokens: 1 },
            } as ConverseCommandOutput;
          },
        }),
      });
      await client.converse({
        modelId: `openai.gpt-oss-${suffix}`,
        region,
        messages: [{ role: "user", content: [{ text: "Draft the spec." }] }],
      });
      client.destroy();
      return sent[0]?.input.outputConfig?.effort === "low";
    }),
    { seed: SEED, numRuns: RUNS },
  );
  assert.equal(slipped.failed, true);
  assert.deepEqual(slipped.counterexample, ["a"]);
});
