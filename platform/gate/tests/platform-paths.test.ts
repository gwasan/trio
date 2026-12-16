import assert from "node:assert/strict";
import { test } from "node:test";

import { areaForPath } from "../src/areas.ts";

test("the work-item model under specs/platform is a platform path", () => {
  assert.deepEqual(areaForPath("specs/platform/model/WorkItem.tla"), { kind: "platform" });
  assert.deepEqual(areaForPath("specs/platform/2026-12-16-prototype-design.md"), { kind: "platform" });
  assert.deepEqual(areaForPath("specs/payments/item.md"), { kind: "team", team: "payments" });
  assert.deepEqual(areaForPath("specs/billing/secret.md"), { kind: "unknown", file: "specs/billing/secret.md" });
  assert.deepEqual(areaForPath("specs/platformx/x.md"), { kind: "unknown", file: "specs/platformx/x.md" });
  assert.deepEqual(areaForPath("specs/platform/../orders/x.md"), {
    kind: "unknown",
    file: "specs/platform/../orders/x.md",
  });
});
