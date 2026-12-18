import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { after } from "node:test";

import { deleteBuildxScratch } from "../src/buildx-deploy.ts";
import { parallelPropertyFiles, registerProperties } from "./property-locks.ts";

registerProperties(parallelPropertyFiles["bug-properties-buildx.test.ts"] ?? []);

after(() => {
  const dir = deleteBuildxScratch();
  if (dir !== undefined) assert.equal(existsSync(dir), false);
});
