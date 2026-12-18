import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { after } from "node:test";

import { deleteSpendCapScratch } from "../src/spend-cap-schema.ts";
import { parallelPropertyFiles, registerProperties } from "./property-locks.ts";

registerProperties(parallelPropertyFiles["bug-properties-spend-cap.test.ts"] ?? []);

after(() => {
  const dir = deleteSpendCapScratch();
  if (dir !== undefined) assert.equal(existsSync(dir), false);
});
