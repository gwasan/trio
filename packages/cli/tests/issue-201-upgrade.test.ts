import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { upgrade } from "../src/upgrade.ts";
import { trioRootFrom, trioVersion } from "../src/version.ts";

test("trio upgrade refreshes generated deploy templates and keeps trio.config.yaml", async () => {
  const dir = mkdtempSync(join(tmpdir(), "trio-201-upgrade-"));
  try {
    const trio = trioRootFrom(import.meta.url);
    const version = trioVersion(trio);
    mkdirSync(join(dir, "deploy"), { recursive: true });
    writeFileSync(
      join(dir, "trio.config.yaml"),
      `trio: "${version}"\napp: demo\nregion: ap-southeast-2\nteams: []\n`,
    );
    writeFileSync(join(dir, "package.json"), `${JSON.stringify({ name: "demo", private: true, packageManager: "pnpm@10.33.4" }, null, 2)}\n`);
    writeFileSync(join(dir, "deploy/app-stack.mjs"), "export const stale = true;\n");
    writeFileSync(join(dir, "deploy/render-stack.mjs"), "console.log('stale');\n");
    const before = readFileSync(join(dir, "trio.config.yaml"), "utf8");
    assert.equal(await upgrade(version, dir), 0);
    assert.equal(readFileSync(join(dir, "deploy/app-stack.mjs"), "utf8"), readFileSync(join(trio, "template/app/deploy/app-stack.mjs"), "utf8"));
    assert.equal(readFileSync(join(dir, "deploy/render-stack.mjs"), "utf8"), readFileSync(join(trio, "template/app/deploy/render-stack.mjs"), "utf8"));
    assert.equal(readFileSync(join(dir, "trio.config.yaml"), "utf8"), before);
    assert.match(readFileSync(join(dir, "deploy/app-stack.mjs"), "utf8"), /TRIO_DELIVERY_MODE/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
