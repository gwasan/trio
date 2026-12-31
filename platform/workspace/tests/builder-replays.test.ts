import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";

import { rehearseBuilderReplays } from "../../../scripts/rehearse-builder-replays.ts";

const baseline = process.env.TRIO_REPLAY_BASELINE ?? "/workspace/trio-v052-work/e2e-single/premise/prepared8";

test("recorded failed builder changes are caught or prevented on the prepared baseline without model calls", {
  skip: existsSync(baseline) ? false : "Set TRIO_REPLAY_BASELINE to a prepared product monorepo.",
  timeout: 1200000,
}, async () => {
  const evidence = await rehearseBuilderReplays(baseline, process.env.TRIO_REPLAY_EVIDENCE);
  assert.equal(evidence.modelCalls, 0);
  assert.ok(evidence["first-f44f177"]);
  assert.ok(evidence["second-8f14ba2"]);
  assert.ok(evidence["fourth-8c914bb"]);
});
