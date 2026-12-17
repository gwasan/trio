import assert from "node:assert/strict";
import { test } from "node:test";

import fc from "fast-check";

import { AwsBedrockConverseClient, BEDROCK_CREDENTIALS_FIX } from "../src/model/aws-client.js";
import { ScriptedBedrockClient, chiefDraftResponse } from "../src/model/fake-client.js";
import type { ConverseRequest } from "../src/model/types.js";
import { bedrockForRun } from "../src/run-work.js";

const SEED = 20261216;
const RUNS = 100;
const letters = fc.constantFrom(..."abcdefghij");

test("aws mode does not use the scripted client, and a missing profile is a Fix line", async () => {
  assert.equal(SEED, 20261216);
  assert.ok(RUNS >= 100);
  const arbitrary = fc.record({
    profile: fc.string({ minLength: 1, maxLength: 12, unit: letters }),
    secret: fc.string({ minLength: 6, maxLength: 12, unit: fc.constantFrom(..."xyz") }),
    request: fc.string({ minLength: 1, maxLength: 12, unit: letters }),
  });
  await fc.assert(
    fc.asyncProperty(arbitrary, async (sample) => {
      const injected = new ScriptedBedrockClient(chiefDraftResponse);
      const chosen = bedrockForRun({
        mode: "aws",
        region: "ap-southeast-2",
        profile: sample.profile,
        injected,
      });
      if (chosen !== injected) return false;
      await chosen.converse(ping(`ask-${sample.request}`));
      const ask = `ask-${sample.request}`;
      if (injected.calls.length !== 1) return false;
      if (injected.calls[0]?.messages.some((message) => JSON.stringify(message).includes(ask)) !== true) return false;
      const fake = bedrockForRun({ mode: "fake", region: "ap-southeast-2", profile: sample.profile });
      if (fake instanceof AwsBedrockConverseClient) return false;
      const profile = `missing-${sample.profile}`;
      const aws = new AwsBedrockConverseClient({
        region: "ap-southeast-2",
        profile,
        createSdk: () => ({
          async send() {
            const error = new Error(`Could not resolve credentials using profile: [${profile}] secret ${sample.secret}`);
            error.name = "CredentialsProviderError";
            throw error;
          },
        }),
      });
      try {
        await aws.converse(ping(`ask-${sample.request}`));
        return false;
      } catch (error) {
        const message = error instanceof Error ? error.message : "";
        return (
          message === BEDROCK_CREDENTIALS_FIX &&
          !message.includes(profile) &&
          !message.includes(sample.secret) &&
          !message.includes(`ask-${sample.request}`)
        );
      }
    }),
    { seed: SEED, numRuns: RUNS },
  );
  const slipped = await fc.check(
    fc.asyncProperty(arbitrary, async (sample) => {
      const scripted = bedrockForRun({ mode: "aws", region: "ap-southeast-2", profile: sample.profile });
      return scripted instanceof ScriptedBedrockClient;
    }),
    { seed: SEED, numRuns: RUNS },
  );
  assert.equal(slipped.failed, true);
});

function ping(text: string): ConverseRequest {
  return {
    modelId: "openai.gpt-oss-20b-1:0",
    region: "ap-southeast-2",
    messages: [{ role: "user", content: [{ text }] }],
  };
}
