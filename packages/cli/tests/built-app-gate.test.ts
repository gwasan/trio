import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { hasBannedComment } from "../../../platform/gate/src/check-comments.ts";
import { createTempDir, deleteTempDir } from "../../../platform/gate/src/temp-dir.ts";
import { addTeam } from "../src/add-team.ts";
import { check } from "../src/check.ts";
import { createApp } from "../src/new-app.ts";
import { trioRootFrom } from "../src/version.ts";

const trio = trioRootFrom(import.meta.url);
const teams = ["payments", "orders", "catalog", "accounts", "support"] as const;

function run(
  command: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): { status: number | null; output: string } {
  const result = spawnSync(command, [...args], {
    cwd,
    encoding: "utf8",
    env: { ...env, CI: "true" },
    timeout: 300_000,
    maxBuffer: 20 * 1024 * 1024,
  });
  return { status: result.status, output: `${result.stdout ?? ""}\n${result.stderr ?? ""}` };
}

test("five teams with web and api pass the gate after the framework build", { timeout: 900_000 }, () => {
  const dir = createTempDir("trio-built-gate-");
  const pack = process.env.TRIO_GATE_PACK;
  process.env.TRIO_GATE_PACK = "1";
  try {
    assert.equal(createApp(dir), 0);
    for (const team of teams) {
      assert.equal(addTeam(team, dir, { web: "nextjs", api: "nestjs" }), 0, team);
      const yaml = readFileSync(join(dir, "config/teams", team, "team.yaml"), "utf8");
      assert.match(yaml, /web: nextjs/);
      assert.match(yaml, /api: nestjs/);
      assert.equal(existsSync(join(dir, "apps", team, "web", "src/public.ts")), true, team);
      assert.equal(existsSync(join(dir, "apps", team, "api", "src/public.ts")), true, team);
    }
    const install = run("pnpm", ["install", "--frozen-lockfile"], dir);
    assert.equal(install.status, 0, install.output);
    for (const team of teams) {
      const web = run("pnpm", ["build:framework"], join(dir, "apps", team, "web"));
      assert.equal(web.status, 0, web.output);
      const api = run("pnpm", ["build:framework"], join(dir, "apps", team, "api"));
      assert.equal(api.status, 0, api.output);
    }
    const sampleWeb = join(dir, "apps/payments/web");
    const sampleApi = join(dir, "apps/support/api");
    assert.equal(existsSync(join(sampleWeb, ".next")), true);
    assert.equal(existsSync(join(sampleWeb, "next-env.d.ts")), true);
    assert.equal(existsSync(join(sampleApi, "dist")), true);
    assert.equal(hasBannedComment(readFileSync(join(sampleWeb, "next-env.d.ts"), "utf8")), true);
    const previous = process.env.TRIO_JSONSCHEMA_BIN;
    const schema = join(trio, ".venv/bin/check-jsonschema");
    if (existsSync(schema)) process.env.TRIO_JSONSCHEMA_BIN = schema;
    const lines: string[] = [];
    const log = console.log;
    const writeError = console.error;
    const errors: string[] = [];
    console.log = (...args: unknown[]) => {
      lines.push(args.map((arg) => String(arg)).join(" "));
    };
    console.error = (...args: unknown[]) => {
      errors.push(args.map((arg) => String(arg)).join(" "));
    };
    let status = 1;
    try {
      status = check(dir);
    } finally {
      console.log = log;
      console.error = writeError;
      if (previous === undefined) delete process.env.TRIO_JSONSCHEMA_BIN;
      else process.env.TRIO_JSONSCHEMA_BIN = previous;
    }
    assert.equal(status, 0, `${errors.join("\n")}\n${lines.join("\n")}`);
    assert.ok(lines.includes("check: ok"), lines.join("\n"));
    assert.equal(existsSync(join(sampleWeb, ".next")), true);
    assert.equal(existsSync(join(sampleWeb, "next-env.d.ts")), true);
    assert.equal(existsSync(join(sampleApi, "dist")), true);
  } finally {
    if (pack === undefined) delete process.env.TRIO_GATE_PACK;
    else process.env.TRIO_GATE_PACK = pack;
    deleteTempDir(dir);
  }
});
