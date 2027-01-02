import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { workspaceClientSource } from "../src/client.ts";

test("the workspace client script parses", () => {
  const dir = mkdtempSync(join(tmpdir(), "trio-workspace-client-"));
  try {
    const file = join(dir, "workspace.js");
    const source = workspaceClientSource();
    writeFileSync(file, source);
    const checked = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
    assert.equal(checked.status, 0, checked.stderr);
    assert.match(source, /location\.pathname\.replace\(\/\\\/\$\/, ""\)/);
    assert.match(source, /event\.data !== "refresh"/);
    assert.match(source, /memoryLoadKey === key/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
