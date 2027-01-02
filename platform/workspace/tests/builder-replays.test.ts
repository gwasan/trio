import assert from "node:assert/strict";
import { test } from "node:test";

import { rehearseBuilderReplays } from "../../../scripts/rehearse-builder-replays.ts";
import { recordedCheckout, recordedCommits } from "./recorded-baseline.ts";

const baseline = recordedCheckout(recordedCommits.prepared8, true);

test("recorded failed builder changes are caught or prevented on the prepared baseline without model calls", {
  timeout: 1200000,
}, async () => {
  const evidence = await rehearseBuilderReplays(baseline, process.env.TRIO_REPLAY_EVIDENCE);
  assert.equal(evidence.modelCalls, 0);
  assert.ok(evidence["first-f44f177"]);
  assert.ok(evidence["second-8f14ba2"]);
  assert.ok(evidence["fourth-8c914bb"]);
});
