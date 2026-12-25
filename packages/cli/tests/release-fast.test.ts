import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const trio = join(fileURLToPath(new URL(".", import.meta.url)), "../../..");

test("release workflow skips the duplicate Gate re-run and still packs, boots, and publishes", () => {
  const release = readFileSync(join(trio, ".github/workflows/release.yml"), "utf8");
  assert.equal(/^\s*run: pnpm gate\s*$/m.test(release), false);
  assert.equal(release.includes("- name: Gate"), false);
  assert.match(release, /verify-release-tag\.ts/);
  assert.match(release, /pack-release\.ts release/);
  assert.match(release, /container-proof\.sh release/);
  assert.match(release, /gh release create/);
  assert.match(release, /origin\/main|on main|merge-base/);
  assert.match(release, /gate/);
});
