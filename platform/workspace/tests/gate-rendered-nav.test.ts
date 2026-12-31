import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { createRecordedCheckout, failures, recordedSkip, runBuilderGate } from "./fixtures/recorded-gate.ts";

test("rendered navigation built from a list passes the gate on the recorded fourth attempt", {
  skip: recordedSkip,
  timeout: 600000,
}, () => {
  const dir = createRecordedCheckout();
  try {
    const nav = readFileSync(join(dir, "apps/truecontact-web/app/components/navigation.tsx"), "utf8");
    assert.match(nav, /href=\{item\.href\}/);
    const { out } = runBuilderGate(dir);
    assert.equal(out.includes("does not link to these pages"), false, failures(out));
    assert.equal(out.includes("does not link to:"), false, failures(out));
    assert.match(out, /trio-product-gate: booted|browser errors|axe-core found/, "gate stopped before the rendered checks: " + failures(out));
    assert.doesNotMatch(out, /could not be loaded|could not be launched/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
