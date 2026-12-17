import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { setLogger } from "@google/adk";

import fc from "fast-check";

import { BEDROCK_CREDENTIALS_FIX } from "../src/model/aws-client.js";
import { ScriptedBedrockClient, chiefDraftResponse } from "../src/model/fake-client.js";
import { UnmeteredCallError } from "../src/model/spend.js";
import { runLocalWorkItem } from "../src/run-work.js";

setLogger(null);

const SEED = 20261216;
const RUNS = 100;
const letters = fc.constantFrom(..."abcdefghij");
const configDir = fileURLToPath(new URL("../../config", import.meta.url));

test("aws mode does not use the scripted client, and a missing profile leaves no spec", async () => {
  assert.equal(SEED, 20261216);
  assert.ok(RUNS >= 100);
  const arbitrary = fc.record({
    profile: fc.string({ minLength: 1, maxLength: 12, unit: letters }),
    secret: fc.string({ minLength: 6, maxLength: 12, unit: fc.constantFrom(..."xyz") }),
    request: fc.string({ minLength: 1, maxLength: 12, unit: letters }),
  });
  const previousMode = process.env.TRIO_BEDROCK_MODE;
  const previousProfile = process.env.AWS_PROFILE;
  try {
    await fc.assert(
      fc.asyncProperty(arbitrary, async (sample) => {
        const profile = `missing-${sample.profile}`;
        const request = `ask-${sample.request} ${sample.secret}`;
        process.env.TRIO_BEDROCK_MODE = "aws";
        process.env.AWS_PROFILE = profile;
        const failedRoot = mkdtempSync(path.join(tmpdir(), "trio-aws-property-"));
        const injectedRoot = mkdtempSync(path.join(tmpdir(), "trio-aws-injected-"));
        try {
          const missing = await runLocalWorkItem({
            team: "payments",
            request,
            workRoot: failedRoot,
            configDir,
            dockerPresent: true,
            spawnEngineer: () => ({ code: 0 }),
          });
          if (missing.ok || missing.error !== BEDROCK_CREDENTIALS_FIX) return false;
          if (missing.error.includes(profile) || missing.error.includes(sample.secret) || missing.error.includes(request)) return false;
          if (markdownSpecs(failedRoot).length !== 0) return false;
          const injected = new ScriptedBedrockClient(chiefDraftResponse);
          const recorded = await runLocalWorkItem({
            team: "payments",
            request,
            workRoot: injectedRoot,
            configDir,
            dockerPresent: true,
            bedrock: injected,
            spawnEngineer: () => ({ code: 0 }),
          });
          if (!recorded.ok || recorded.state !== "WaitingOwnerYes") return false;
          return injected.calls.some((call) => JSON.stringify(call.messages).includes(`ask-${sample.request}`));
        } finally {
          rmSync(failedRoot, { recursive: true, force: true });
          rmSync(injectedRoot, { recursive: true, force: true });
        }
      }),
      { seed: SEED, numRuns: RUNS },
    );
    const slipped = await fc.check(
      fc.asyncProperty(arbitrary, async (sample) => {
        process.env.TRIO_BEDROCK_MODE = "aws";
        process.env.AWS_PROFILE = `missing-${sample.profile}`;
        const workRoot = mkdtempSync(path.join(tmpdir(), "trio-aws-slipped-"));
        try {
          const missing = await runLocalWorkItem({
            team: "payments",
            request: `ask-${sample.request}`,
            workRoot,
            configDir,
            dockerPresent: true,
            spawnEngineer: () => ({ code: 0 }),
          });
          return missing.ok === true || markdownSpecs(workRoot).length > 0;
        } finally {
          rmSync(workRoot, { recursive: true, force: true });
        }
      }),
      { seed: SEED, numRuns: RUNS },
    );
    assert.equal(slipped.failed, true);
  } finally {
    if (previousMode === undefined) delete process.env.TRIO_BEDROCK_MODE;
    else process.env.TRIO_BEDROCK_MODE = previousMode;
    if (previousProfile === undefined) delete process.env.AWS_PROFILE;
    else process.env.AWS_PROFILE = previousProfile;
  }
});

test("a stalled model error names the provider failure and leaves no spec", async () => {
  assert.equal(SEED, 20261216);
  assert.ok(RUNS >= 100);
  const token = fc.string({ minLength: 1, maxLength: 8, unit: letters });
  await fc.assert(
    fc.asyncProperty(token, async (name) => {
      const request = `ask-${name}`;
      const workRoot = mkdtempSync(path.join(tmpdir(), "trio-stall-property-"));
      try {
        const bedrock = new ScriptedBedrockClient(() => {
          throw new UnmeteredCallError(`ValidationException: the model refused ${name}`);
        });
        const result = await runLocalWorkItem({
          team: "payments",
          request,
          workRoot,
          configDir,
          dockerPresent: false,
          bedrock,
          spawnEngineer: () => {
            throw new Error("the engineer must not start");
          },
        });
        return (
          result.ok === false &&
          typeof result.spentUsd === "number" &&
          (result.error ?? "").startsWith("Fix:") &&
          (result.error ?? "").includes("ValidationException") &&
          (result.error ?? "").includes(name) &&
          !(result.error ?? "").includes(request) &&
          markdownSpecs(workRoot).length === 0
        );
      } finally {
        rmSync(workRoot, { recursive: true, force: true });
      }
    }),
    { seed: SEED, numRuns: RUNS },
  );
  const slipped = await fc.check(
    fc.asyncProperty(token, async (name) => {
      const workRoot = mkdtempSync(path.join(tmpdir(), "trio-stall-slipped-"));
      try {
        const result = await runLocalWorkItem({
          team: "payments",
          request: `ask-${name}`,
          workRoot,
          configDir,
          dockerPresent: false,
          bedrock: new ScriptedBedrockClient(() => {
            throw new UnmeteredCallError(`ValidationException: the model refused ${name}`);
          }),
        });
        return result.error === "The spec file was not written." || markdownSpecs(workRoot).length > 0;
      } finally {
        rmSync(workRoot, { recursive: true, force: true });
      }
    }),
    { seed: SEED, numRuns: RUNS },
  );
  assert.equal(slipped.failed, true);
});

function markdownSpecs(root: string): string[] {
  const dir = path.join(root, "specs");
  if (!existsSync(dir)) return [];
  const found: string[] = [];
  const walk = (current: string): void => {
    for (const name of readdirSync(current)) {
      const child = path.join(current, name);
      if (statSync(child).isDirectory()) walk(child);
      else if (name.endsWith(".md")) found.push(child);
    }
  };
  walk(dir);
  return found;
}
