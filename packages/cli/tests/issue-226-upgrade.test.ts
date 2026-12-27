import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { upgrade } from "../src/upgrade.ts";
import { trioRootFrom, trioVersion } from "../src/version.ts";

test("trio upgrade rewrites local tgz tarball versions in package.json", async () => {
  const dir = mkdtempSync(join(tmpdir(), "trio-226-upgrade-"));
  try {
    const trio = trioRootFrom(import.meta.url);
    const version = trioVersion(trio);
    const previous = "0.4.2";
    mkdirSync(join(dir, "deploy"), { recursive: true });
    writeFileSync(join(dir, "trio.config.yaml"), `trio: "${previous}"\napp: demo\nregion: ap-southeast-2\nteams: []\n`);
    writeFileSync(
      join(dir, "package.json"),
      `${JSON.stringify(
        {
          name: "demo",
          private: true,
          packageManager: "pnpm@10.33.4",
          dependencies: {
            trio: `file:./tgz/trio-${previous}.tgz`,
            "@trio/runtime": `file:tgz/trio-runtime-${previous}.tgz`,
            "@trio/gate": `file:./tgz/trio-gate-${previous}.tgz`,
          },
        },
        null,
        2,
      )}\n`,
    );
    writeFileSync(
      join(dir, "pnpm-workspace.yaml"),
      `packages:\n  - "apps/*/*"\npeerDependencyRules:\n  allowedVersions:\n    "@trio/runtime": "${previous}"\nallowBuilds:\n  trio: true\n  esbuild: true\n`,
    );
    writeFileSync(join(dir, "deploy/app-stack.mjs"), "export const stale = true;\n");
    writeFileSync(join(dir, "deploy/render-stack.mjs"), "console.log('stale');\n");
    assert.equal(await upgrade(version, dir), 0);
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as {
      dependencies: Record<string, string>;
    };
    assert.equal(pkg.dependencies.trio, `file:./tgz/trio-${version}.tgz`);
    assert.equal(pkg.dependencies["@trio/runtime"], `file:tgz/trio-runtime-${version}.tgz`);
    assert.equal(pkg.dependencies["@trio/gate"], `file:./tgz/trio-gate-${version}.tgz`);
    assert.equal(JSON.stringify(pkg).includes(`-${previous}.tgz`), false);
    const workspace = readFileSync(join(dir, "pnpm-workspace.yaml"), "utf8");
    assert.match(workspace, new RegExp(`"@trio/runtime": "${version.replaceAll(".", "\\.")}"`));
    assert.match(readFileSync(join(dir, "trio.config.yaml"), "utf8"), new RegExp(`trio: "${version.replaceAll(".", "\\.")}"`));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
