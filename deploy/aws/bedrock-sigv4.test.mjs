import assert from "node:assert/strict";
import { test } from "node:test";

import fc from "fast-check";

import { signBedrockRequest } from "../../template/app/deploy/bedrock.mjs";
import { FIXED_VECTOR, referenceSignature, signatureOf } from "./bedrock-sigv4.mjs";

const SEED = 20261216;
const RUNS = 100;

test("signBedrockRequest matches the fixed SigV4 vector for a colon model id", () => {
  const signed = signBedrockRequest(FIXED_VECTOR);
  assert.equal(signed.url, "https://bedrock-runtime.ap-southeast-2.amazonaws.com/model/openai.gpt-oss-20b-1%3A0/converse");
  assert.equal(signed.url.includes("%253A"), false);
  assert.equal(signatureOf(signed), FIXED_VECTOR.signature);
  const withToken = signBedrockRequest({
    ...FIXED_VECTOR,
    credentials: { ...FIXED_VECTOR.credentials, sessionToken: "SESSIONTOKENEXAMPLE" },
  });
  assert.equal(signatureOf(withToken), FIXED_VECTOR.sessionSignature);
});

test("the signer before issue 136 does not match the fixed vector", () => {
  const old = referenceSignature({ ...FIXED_VECTOR, doubleEncode: false, blankLineBeforeSignedHeaders: false });
  const doubleOnly = referenceSignature({ ...FIXED_VECTOR, doubleEncode: true, blankLineBeforeSignedHeaders: false });
  assert.notEqual(old, FIXED_VECTOR.signature);
  assert.notEqual(doubleOnly, FIXED_VECTOR.signature);
  assert.equal(
    referenceSignature({ ...FIXED_VECTOR, doubleEncode: true, blankLineBeforeSignedHeaders: true }),
    FIXED_VECTOR.signature,
  );
});

test("property: signatures use the double-encoded canonical path and the blank line before signed headers", () => {
  const model = fc
    .tuple(
      fc.constantFrom("openai.gpt-oss-20b-1", "openai.gpt-oss-120b-1", "amazon.nova-lite-v1", "qwen.qwen3-coder-30b-a3b-v1"),
      fc.constantFrom(":0", ":1", ""),
    )
    .map(([name, suffix]) => name + suffix);
  fc.assert(
    fc.property(
      model,
      fc.string({ maxLength: 40 }),
      fc.option(fc.stringMatching(/^[A-Za-z0-9/+=]{8,30}$/), { nil: undefined }),
      fc.integer({ min: 0, max: 200_000 }),
      (modelId, text, sessionToken, seconds) => {
        const input = {
          region: "ap-southeast-2",
          modelId,
          body: JSON.stringify({ messages: [{ role: "user", content: [{ text }] }] }),
          credentials: { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY", sessionToken },
          now: new Date(Date.UTC(2026, 11, 17) + seconds * 1000),
        };
        const signed = signBedrockRequest(input);
        assert.equal(signed.url.includes("%3A") , modelId.includes(":"));
        assert.equal(signed.url.includes("%253A"), false);
        assert.equal(signatureOf(signed), referenceSignature({ ...input, doubleEncode: true, blankLineBeforeSignedHeaders: true }));
        assert.notEqual(signatureOf(signed), referenceSignature({ ...input, doubleEncode: false, blankLineBeforeSignedHeaders: false }));
      },
    ),
    { seed: SEED, numRuns: RUNS },
  );
});
