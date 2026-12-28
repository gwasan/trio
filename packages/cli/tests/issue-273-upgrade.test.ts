import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { upgrade } from "../src/upgrade.ts";
import { trioRootFrom, trioVersion } from "../src/version.ts";

test("#273 trio upgrade refreshes deploy/agent.Dockerfile and deploy/bedrock.mjs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "trio-273-upgrade-"));
  try {
    const trio = trioRootFrom(import.meta.url);
    const version = trioVersion(trio);
    mkdirSync(join(dir, "deploy"), { recursive: true });
    writeFileSync(join(dir, "trio.config.yaml"), `trio: "${version}"\napp: sample\nregion: ap-southeast-2\nteams: []\n`);
    writeFileSync(join(dir, "package.json"), `${JSON.stringify({ name: "sample", private: true, packageManager: "pnpm@10.33.4" }, null, 2)}\n`);
    writeFileSync(join(dir, "deploy/agent.Dockerfile"), "FROM stale\n");
    writeFileSync(join(dir, "deploy/bedrock.mjs"), "export const stale = true;\n");
    writeFileSync(join(dir, "deploy/portal.Dockerfile"), "FROM stale-portal\n");
    assert.equal(await upgrade(version, dir), 0);
    assert.equal(
      readFileSync(join(dir, "deploy/agent.Dockerfile"), "utf8"),
      readFileSync(join(trio, "template/app/deploy/agent.Dockerfile"), "utf8"),
    );
    assert.equal(
      readFileSync(join(dir, "deploy/bedrock.mjs"), "utf8"),
      readFileSync(join(trio, "template/app/deploy/bedrock.mjs"), "utf8"),
    );
    assert.equal(
      readFileSync(join(dir, "deploy/portal.Dockerfile"), "utf8"),
      readFileSync(join(trio, "template/app/deploy/portal.Dockerfile"), "utf8"),
    );
    assert.match(readFileSync(join(dir, "deploy/agent.Dockerfile"), "utf8"), /opencode-ai@/);
    assert.match(readFileSync(join(dir, "deploy/portal.Dockerfile"), "utf8"), /opencode-ai@/);
    assert.match(readFileSync(join(dir, "deploy/agent.Dockerfile"), "utf8"), /package-cache|\/home\/node\/\.cache\/packages/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
