import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { after } from "node:test";

import { deleteUmaskScratch } from "../src/umask-checkout.ts";
import { parallelPropertyFiles, registerProperties } from "./property-locks.ts";

registerProperties(parallelPropertyFiles["bug-properties-umask.test.ts"] ?? []);

after(() => {
  const dir = deleteUmaskScratch();
  if (dir !== undefined) assert.equal(existsSync(dir), false);
});
