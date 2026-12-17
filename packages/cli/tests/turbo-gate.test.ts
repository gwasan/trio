import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { createTempDir, deleteTempDir } from "../../../platform/gate/src/temp-dir.ts";
import { platformDriftProblems } from "../../../platform/gate/src/platform-drift.ts";
import { packageTaskFilters } from "../../../platform/gate/src/turbo-filter.ts";
import { addTeam } from "../src/add-team.ts";
import { check } from "../src/check.ts";
import { createApp } from "../src/new-app.ts";
import { packageTaskEnv, turboArguments } from "../src/turbo-run.ts";
import { trioRootFrom } from "../src/version.ts";

const trio = trioRootFrom(import.meta.url);

function linkRuntime(dir: string): { readonly link: string; readonly types: string } {
  const link = join(dir, "node_modules/trio");
  const types = join(dir, "node_modules/@types/node");
  mkdirSync(join(dir, "node_modules/@types"), { recursive: true });
  symlinkSync(trio, link, "dir");
  symlinkSync(join(trio, "node_modules/@types/node"), types, "dir");
  return { link, types };
}

test("a hand edit of turbo.json fails the gate with a Fix", () => {
  const dir = createTempDir("trio-turbo-drift-");
  const errors: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    errors.push(args.map(String).join(" "));
  };
  try {
    assert.equal(createApp(dir), 0);
    assert.deepEqual(platformDriftProblems(dir, trio), []);
    const file = join(dir, "turbo.json");
    const turbo = JSON.parse(readFileSync(file, "utf8")) as { tasks?: Record<string, unknown> };
    delete turbo.tasks?.test;
    writeFileSync(file, `${JSON.stringify(turbo, null, 2)}\n`);
    assert.equal(check(dir), 1);
    assert.match(errors.join("\n"), /Fix: turbo\.json/);
  } finally {
    console.error = original;
    deleteTempDir(dir);
  }
});

test("an app without turbo.json still passes the gate", { timeout: 180_000 }, () => {
  const dir = createTempDir("trio-no-turbo-");
  const previous = process.env.TRIO_JSONSCHEMA_BIN;
  let link = "";
  let types = "";
  try {
    assert.equal(createApp(dir), 0);
    rmSync(join(dir, "turbo.json"));
    const linked = linkRuntime(dir);
    link = linked.link;
    types = linked.types;
    assert.equal(addTeam("payments", dir), 0);
    assert.equal(existsSync(join(dir, "turbo.json")), true);
    rmSync(join(dir, "turbo.json"));
    const schema = join(trio, ".venv/bin/check-jsonschema");
    if (existsSync(schema)) process.env.TRIO_JSONSCHEMA_BIN = schema;
    const lines: string[] = [];
    const original = console.log;
    console.log = (...args: unknown[]) => {
      lines.push(args.map((arg) => String(arg)).join(" "));
      original(...args);
    };
    try {
      assert.equal(check(dir), 0);
    } finally {
      console.log = original;
    }
    assert.equal(lines.some((line) => line.startsWith("turbo:")), false);
  } finally {
    if (previous === undefined) delete process.env.TRIO_JSONSCHEMA_BIN;
    else process.env.TRIO_JSONSCHEMA_BIN = previous;
    rmSync(link, { force: true });
    rmSync(types, { force: true });
    deleteTempDir(dir);
  }
});

test("turbo arguments keep the cache local and name each selected package", () => {
  const args = turboArguments(["@app/billing-api", "@app/ledger-web"]);
  assert.ok(args.includes("--cache=local:rw"));
  assert.equal(args.some((arg) => arg.includes("remote")), false);
  assert.ok(args.includes("--filter=@app/billing-api"));
  assert.ok(args.includes("--filter=@app/ledger-web"));
  assert.deepEqual(turboArguments(undefined).filter((arg) => arg.startsWith("--filter=")), []);
  const env = packageTaskEnv("/tmp/app", trio);
  assert.equal(env.TURBO_TELEMETRY_DISABLED, "1");
  assert.equal(env.DO_NOT_TRACK, "1");
  assert.equal(env.TURBO_TOKEN, undefined);
  assert.equal(env.TURBO_TEAM, undefined);
});

test("a change to one team runs that team and its dependants", () => {
  const dir = createTempDir("trio-turbo-filter-app-");
  try {
    assert.equal(createApp(dir), 0);
    assert.equal(addTeam("payments", dir), 0);
    assert.equal(addTeam("billing", dir), 0);
    assert.equal(addTeam("ledger", dir), 0);
    const entry = join(dir, "apps/ledger/web/src/index.ts");
    writeFileSync(
      entry,
      `import { health } from "../../../billing/api/src/index.ts";\n${readFileSync(entry, "utf8")}export const billing = health;\n`,
    );
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: "trio",
      GIT_AUTHOR_EMAIL: "trio@example.com",
      GIT_COMMITTER_NAME: "trio",
      GIT_COMMITTER_EMAIL: "trio@example.com",
    };
    const git = (args: readonly string[]) => {
      const result = spawnSync("git", [...args], { cwd: dir, encoding: "utf8", env: gitEnv });
      assert.equal(result.status, 0, result.stderr);
    };
    git(["init", "-b", "main"]);
    git(["add", "."]);
    git(["commit", "-m", "base"]);
    const base = spawnSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8", env: gitEnv });
    writeFileSync(join(dir, "apps/billing/api/src/index.ts"), `${readFileSync(join(dir, "apps/billing/api/src/index.ts"), "utf8")}export const marker = 1;\n`);
    git(["add", "apps/billing/api/src/index.ts"]);
    git(["commit", "-m", "billing"]);
    const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8", env: gitEnv });
    const env = { PR_NUMBER: "12", BASE_SHA: base.stdout.trim(), HEAD_SHA: head.stdout.trim() };
    const filters = packageTaskFilters(dir, env);
    assert.deepEqual(filters, ["@app/billing-api", "@app/billing-web", "@app/ledger-web"]);
    const turbo = join(trio, "node_modules/.bin/turbo");
    const result = spawnSync(turbo, [...turboArguments(filters), "--dry-run=json"], {
      cwd: dir,
      encoding: "utf8",
      env: { ...gitEnv, PATH: `${join(trio, "node_modules/.bin")}:${process.env.PATH ?? ""}` },
      maxBuffer: 20 * 1024 * 1024,
    });
    assert.equal(result.status, 0, `${result.stdout ?? ""}\n${result.stderr ?? ""}`);
    const parsed = JSON.parse(result.stdout ?? "") as { tasks?: ReadonlyArray<{ package?: string }> };
    const ran = [...new Set((parsed.tasks ?? []).map((task) => task.package).filter((name): name is string => name !== undefined))].sort();
    assert.deepEqual(ran, ["@app/billing-api", "@app/billing-web", "@app/ledger-web"]);
  } finally {
    deleteTempDir(dir);
  }
});
