import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { parse } from "yaml";

import { createTempDir, deleteTempDir } from "../../../platform/gate/src/temp-dir.ts";
import { main } from "../src/cli.ts";

test("trio add-team --target-repo writes config and skips apps", async () => {
  const parent = createTempDir("trio-add-external-");
  const dir = join(parent, "workspace");
  try {
    assert.equal(
      await main(["init", dir, "--teams", "lookup", "--target-repo", "truecontact=gwasan/trio-demo-truecontact:main"]),
      0,
    );
    assert.equal(await main(["add-team", "alerts", "--target-repo", "gwasan/trio-demo-truecontact", "--dir", dir]), 0);
    assert.equal(existsSync(join(dir, "apps")), false);
    assert.equal(existsSync(join(dir, "apps/alerts")), false);
    const yaml = parse(readFileSync(join(dir, "config/teams/alerts/team.yaml"), "utf8")) as {
      team: string;
      extra_checks: unknown;
      tools: unknown;
      targetRepos: unknown;
    };
    assert.equal(yaml.team, "alerts");
    assert.deepEqual(yaml.extra_checks, []);
    assert.deepEqual(yaml.tools, []);
    assert.deepEqual(yaml.targetRepos, [
      { name: "trio-demo-truecontact", repo: "gwasan/trio-demo-truecontact", defaultBranch: "main" },
    ]);
    assert.equal(existsSync(join(dir, "config/teams/alerts/routines.yaml")), true);
    const config = parse(readFileSync(join(dir, "trio.config.yaml"), "utf8")) as {
      teams: string[];
      secrets: { team_passwords: Record<string, string> };
    };
    assert.equal(config.teams.includes("alerts"), true);
    assert.equal(config.secrets.team_passwords.alerts, "secret://team-alerts-password");
  } finally {
    deleteTempDir(parent);
  }
});

test("trio add-team inherits workspace targetRepos on an external-repo-only workspace", async () => {
  const parent = createTempDir("trio-add-inherit-");
  const dir = join(parent, "workspace");
  try {
    assert.equal(await main(["init", dir, "--teams", "lookup", "--target-repo", "gwasan/trio-demo-truecontact"]), 0);
    assert.equal(await main(["add-team", "operations", "--dir", dir]), 0);
    assert.equal(existsSync(join(dir, "apps/operations")), false);
    const yaml = parse(readFileSync(join(dir, "config/teams/operations/team.yaml"), "utf8")) as {
      targetRepos: unknown;
    };
    assert.deepEqual(yaml.targetRepos, [
      { name: "trio-demo-truecontact", repo: "gwasan/trio-demo-truecontact", defaultBranch: "main" },
    ]);
  } finally {
    deleteTempDir(parent);
  }
});
