import assert from "node:assert/strict";
import { test } from "node:test";

import { replayFourthBuilder } from "../../../scripts/replay-fourth-builder.ts";
import { recordedCheckout, recordedCommits } from "./recorded-baseline.ts";

const baseline = recordedCheckout(recordedCommits.prepared8, true);

test("fourth recorded attempt passes navigation and fails contrast, landmarks and cross-origin requests", {
  timeout: 600000,
}, () => {
  const result = replayFourthBuilder(baseline);
  assert.equal(result.status, 1);
});
