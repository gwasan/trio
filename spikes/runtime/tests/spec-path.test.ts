import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { specRelativePath, writeWorkItem } from "../src/work-item.js";

test("the runtime writes a spec from the work item id and removes the slug file", () => {
  const root = mkdtempSync(path.join(tmpdir(), "trio-spec-id-"));
  try {
    const identifier = "payments-20261217-01";
    const directory = path.join(root, "specs", "payments");
    mkdirSync(directory, { recursive: true });
    writeFileSync(
      path.join(directory, `${identifier}-show-the-fare.md`),
      `---\nidentifier: "${identifier}"\nteam: payments\nstate: building\n---\nWhy: show the fare\n`,
    );
    const written = writeWorkItem(root, {
      identifier,
      team: "payments",
      name: "show-the-seeded-fare",
      state: "Building",
      retryCount: 0,
      stalled: false,
      why: "show the seeded fare",
      checks: [{ number: 1, says: "The fare is shown", test: "apps/payments/api/tests/fare.test.ts" }],
      checksLocked: false,
    });
    assert.equal(specRelativePath({ team: "payments", identifier, name: "show-the-fare" }), `specs/payments/${identifier}.md`);
    assert.equal(written, path.join(root, "specs", "payments", `${identifier}.md`));
    assert.deepEqual(readdirSync(directory).sort(), [`${identifier}.md`]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
