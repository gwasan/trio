import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";

import { replayFourthBuilder } from "../../../scripts/replay-fourth-builder.ts";

const baseline = process.env.TRIO_REPLAY_BASELINE ?? "/workspace/trio-v052-work/e2e-single/premise/prepared8";

test("fourth recorded attempt passes navigation and fails contrast, landmarks and cross-origin requests", {
  skip: existsSync(baseline) ? false : "Set TRIO_REPLAY_BASELINE to a product monorepo based on 8c914bb.",
  timeout: 600000,
}, () => {
  const result = replayFourthBuilder(baseline);
  assert.equal(result.status, 1);
});
