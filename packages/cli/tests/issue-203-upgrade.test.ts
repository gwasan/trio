import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { upgrade } from "../src/upgrade.ts";
import { trioRootFrom, trioVersion } from "../src/version.ts";

test("trio upgrade refreshes the @trio/runtime pin and README runtime link", async () => {
  const dir = mkdtempSync(join(tmpdir(), "trio-203-upgrade-"));
  try {
    const trio = trioRootFrom(import.meta.url);
    const version = trioVersion(trio);
    const previous = "0.4.2";
    mkdirSync(join(dir, "deploy"), { recursive: true });
    writeFileSync(join(dir, "trio.config.yaml"), `trio: "${previous}"\napp: demo\nregion: ap-southeast-2\nteams: []\n`);
    writeFileSync(join(dir, "package.json"), `${JSON.stringify({ name: "demo", private: true, packageManager: "pnpm@10.33.4" }, null, 2)}\n`);
    writeFileSync(
      join(dir, "pnpm-workspace.yaml"),
      `packages:\n  - "apps/*/*"\npeerDependencyRules:\n  allowedVersions:\n    "@trio/runtime": "${previous}"\nallowBuilds:\n  trio: true\n  esbuild: true\n`,
    );
    writeFileSync(
      join(dir, "README.md"),
      `pnpm add -w https://github.com/gwasan/trio/releases/download/v${previous}/trio-runtime-${previous}.tgz\n`,
    );
    writeFileSync(join(dir, "deploy/app-stack.mjs"), "export const stale = true;\n");
    writeFileSync(join(dir, "deploy/render-stack.mjs"), "console.log('stale');\n");
    assert.equal(await upgrade(version, dir), 0);
    const workspace = readFileSync(join(dir, "pnpm-workspace.yaml"), "utf8");
    assert.match(workspace, new RegExp(`"@trio/runtime": "${version.replaceAll(".", "\\.")}"`));
    assert.equal(workspace.includes(`"@trio/runtime": "${previous}"`), false);
    const readme = readFileSync(join(dir, "README.md"), "utf8");
    assert.match(readme, new RegExp(`trio-runtime-${version.replaceAll(".", "\\.")}\\.tgz`));
    assert.equal(readme.includes(`trio-runtime-${previous}.tgz`), false);
    assert.match(readme, new RegExp(`/v${version.replaceAll(".", "\\.")}/`));
    assert.match(readFileSync(join(dir, "trio.config.yaml"), "utf8"), new RegExp(`trio: "${version.replaceAll(".", "\\.")}"`));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
