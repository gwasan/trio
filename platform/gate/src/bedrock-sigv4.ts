import fc from "fast-check";

import { signBedrockRequest } from "../../../template/app/deploy/bedrock.mjs";
import { referenceSignature, signatureOf } from "../../../deploy/aws/bedrock-sigv4.mjs";

export type Sigv4Sample = {
  readonly modelId: string;
  readonly text: string;
  readonly sessionToken: string | undefined;
  readonly seconds: number;
};

export const sigv4Sample: fc.Arbitrary<Sigv4Sample> = fc.record({
  modelId: fc
    .tuple(
      fc.constantFrom("openai.gpt-oss-20b-1", "openai.gpt-oss-120b-1", "amazon.nova-lite-v1", "qwen.qwen3-coder-30b-a3b-v1"),
      fc.constantFrom(":0", ":1", ""),
    )
    .map(([name, suffix]) => name + suffix),
  text: fc.string({ maxLength: 40 }),
  sessionToken: fc.option(fc.stringMatching(/^[A-Za-z0-9/+=]{8,30}$/), { nil: undefined }),
  seconds: fc.integer({ min: 0, max: 200_000 }),
});

function input(sample: Sigv4Sample) {
  return {
    region: "ap-southeast-2",
    modelId: sample.modelId,
    body: JSON.stringify({ messages: [{ role: "user", content: [{ text: sample.text }] }] }),
    credentials:
      sample.sessionToken === undefined
        ? { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY" }
        : {
            accessKeyId: "AKIDEXAMPLE",
            secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
            sessionToken: sample.sessionToken,
          },
    now: new Date(Date.UTC(2026, 11, 17) + sample.seconds * 1000),
  };
}

export function bedrockSignatureHolds(sample: Sigv4Sample): boolean {
  const request = input(sample);
  const signed = signBedrockRequest(request);
  if (signed.url.includes("%253A")) return false;
  if (signed.url.includes("%3A") !== sample.modelId.includes(":")) return false;
  return signatureOf(signed) === referenceSignature({ ...request, doubleEncode: true, blankLineBeforeSignedHeaders: true });
}

export function oldBedrockSignatureHolds(sample: Sigv4Sample): boolean {
  const request = input(sample);
  const old = referenceSignature({ ...request, doubleEncode: false, blankLineBeforeSignedHeaders: false });
  return old === referenceSignature({ ...request, doubleEncode: true, blankLineBeforeSignedHeaders: true });
}
