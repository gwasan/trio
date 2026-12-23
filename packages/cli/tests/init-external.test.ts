import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { parse } from "yaml";

import { createTempDir, deleteTempDir } from "../../../platform/gate/src/temp-dir.ts";
import { main } from "../src/cli.ts";
import { trioRootFrom } from "../src/version.ts";

const trio = trioRootFrom(import.meta.url);
const teams = ["lookup", "verification", "alerts", "operations", "architecture", "compliance-sre"] as const;
const targetRepo = {
  name: "trio-demo-truecontact",
  repo: "gwasan/trio-demo-truecontact",
  defaultBranch: "main",
};

function run(
  command: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): { status: number | null; output: string } {
  const result = spawnSync(command, [...args], {
    cwd,
    encoding: "utf8",
    env,
    timeout: 240_000,
    maxBuffer: 20 * 1024 * 1024,
  });
  return { status: result.status, output: `${result.stdout ?? ""}\n${result.stderr ?? ""}` };
}

function installApp(dir: string): NodeJS.ProcessEnv {
  mkdirSync(join(dir, "node_modules/@types"), { recursive: true });
  symlinkSync(trio, join(dir, "node_modules/trio"), "dir");
  symlinkSync(join(trio, "node_modules/@types/node"), join(dir, "node_modules/@types/node"), "dir");
  const bin = join(dir, "node_modules/.bin");
  mkdirSync(bin, { recursive: true });
  const shim = join(bin, "trio");
  writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${join(trio, "packages/cli/bin/trio.js")}" "$@"\n`);
  chmodSync(shim, 0o755);
  const env: NodeJS.ProcessEnv = { ...process.env };
  const schema = join(trio, ".venv/bin/check-jsonschema");
  if (existsSync(schema)) env.TRIO_JSONSCHEMA_BIN = schema;
  return env;
}

test("trio init writes a six-team external workspace and trio gate passes", { timeout: 300_000 }, async () => {
  const parent = createTempDir("trio-init-external-");
  const dir = join(parent, "trio-demo");
  try {
    const status = await main([
      "init",
      dir,
      "--teams",
      teams.join(","),
      "--target-repo",
      "gwasan/trio-demo-truecontact",
      "--region",
      "ap-southeast-2",
      "--models",
      "openai.gpt-oss-20b-1:0,amazon.nova-lite-v1:0",
      "--git-url",
      "https://github.com/example/trio-demo.git",
      "--app",
      "trio-demo",
    ]);
    assert.equal(status, 0);
    assert.equal(existsSync(join(dir, "apps")), false);
    const config = parse(readFileSync(join(dir, "trio.config.yaml"), "utf8")) as {
      app: string;
      region: string;
      git: { url: string };
      teams: string[];
      models: string[];
      secrets: { team_passwords: Record<string, string> };
    };
    assert.equal(config.app, "trio-demo");
    assert.equal(config.region, "ap-southeast-2");
    assert.equal(config.git.url, "https://github.com/example/trio-demo.git");
    assert.deepEqual([...config.teams].sort(), [...teams].sort());
    assert.deepEqual(config.models, ["openai.gpt-oss-20b-1:0", "amazon.nova-lite-v1:0"]);
    for (const team of teams) {
      const yaml = parse(readFileSync(join(dir, "config/teams", team, "team.yaml"), "utf8")) as {
        team: string;
        extra_checks: unknown;
        tools: unknown;
        targetRepos: unknown;
      };
      assert.equal(yaml.team, team);
      assert.deepEqual(yaml.extra_checks, []);
      assert.deepEqual(yaml.tools, []);
      assert.deepEqual(yaml.targetRepos, [targetRepo]);
      assert.equal(existsSync(join(dir, "config/teams", team, "routines.yaml")), true);
      assert.equal(config.secrets.team_passwords[team], `secret://team-${team}-password`);
      assert.equal(existsSync(join(dir, "apps", team)), false);
    }
    const env = installApp(dir);
    const gated = run(process.execPath, [join(trio, "packages/cli/bin/trio.js"), "gate", "--dir", dir], dir, env);
    assert.equal(gated.status, 0, gated.output);
  } finally {
    deleteTempDir(parent);
  }
});
