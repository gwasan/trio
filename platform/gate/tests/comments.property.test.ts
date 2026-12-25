import assert from "node:assert/strict";
import { test } from "node:test";

import fc from "fast-check";

import { hasBannedComment } from "../src/check-comments.ts";
import { watchPropertyFile } from "./property-locks.ts";

watchPropertyFile();

const SEED = 20261216;
const RUNS = 100;

test("a team comment is rejected unless it is a license header or a tool directive", () => {
  assert.equal(SEED, 20261216);
  assert.ok(RUNS >= 100);
  const word = fc
    .array(fc.constantFrom(..."abcdefghij "), { minLength: 1, maxLength: 12 })
    .map((chars) => chars.join("").trim())
    .filter((text) => text.length > 0);
  const drawn = fc.sample(
    fc.record({
      body: word,
      header: fc.boolean(),
      kind: fc.constantFrom("line" as const, "block" as const),
    }),
    { seed: SEED, numRuns: RUNS },
  );
  assert.equal(drawn.length, RUNS);
  for (const value of drawn) {
    const comment = value.kind === "line" ? `// ${value.body}` : `/* ${value.body} */`;
    const text = value.header ? `${comment}\nexport const value = 1;\n` : `export const value = 1;\n${comment}\n`;
    assert.equal(hasBannedComment(text), true, text);
  }
  const allowed = [
    "/* SPDX-License-Identifier: MIT */\nexport const value = 1;\n",
    "// License: MIT\nexport const value = 1;\n",
    "export const value = 1;\n// eslint-disable-next-line\n",
    "export const value = 1;\n// @ts-expect-error reason\n",
    "export const value = 1;\n// @ts-ignore\n",
    "export const value = 1;\n/* v8 ignore next */\n",
    "export const value = 1;\n// https://github.com/nodejs/node/issues/12345\n",
  ];
  for (const text of allowed) assert.equal(hasBannedComment(text), false, text);
  assert.equal(hasBannedComment("export const value = 1;\n// License: MIT\n"), true);
  assert.equal(hasBannedComment("export const value = 1;\n// workaround for local timing\n"), true);
});
