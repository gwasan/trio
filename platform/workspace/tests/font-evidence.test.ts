import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { productGateScript, withFontEvidence } from "../src/product-gate.ts";
import { recordedCheckout, recordedCommits } from "./recorded-baseline.ts";

test("a browser font finding records the rendered font, browser, and stylesheet responses", () => {
  const script = productGateScript("nextjs");
  assert.match(script, /renders in the browser default font Times New Roman/);
  assert.match(script, /font evidence: computed /);
  assert.match(script, /CSS\.getPlatformFontsForNode/);
  assert.match(script, /executablePath/);
  assert.match(script, /trioStylesheetRequests/);
  assert.match(script, /mobile\.url\(\)/);
  assert.match(script, /port /);

  const baseline = recordedCheckout(recordedCommits.prepared8, false);
  const recorded = readFileSync(baseline + "/scripts/trio-product-gate.mjs", "utf8");
  assert.equal(recorded.includes("font evidence:"), false);
  const evidenced = withFontEvidence(recorded);
  assert.match(evidenced, /renders in the browser default font Times New Roman/);
  assert.match(evidenced, /font evidence: computed /);
  assert.match(evidenced, /CSS\.getPlatformFontsForNode/);
  assert.match(evidenced, /trioStylesheetRequests/);
  assert.equal(withFontEvidence(evidenced), evidenced);
  const digest = evidenced.match(/const TRIO_GATE_SHA256 = "([0-9a-f]+)";/);
  assert.ok(digest);
  assert.notEqual(digest[1], recorded.match(/const TRIO_GATE_SHA256 = "([0-9a-f]+)";/)?.[1]);
});
