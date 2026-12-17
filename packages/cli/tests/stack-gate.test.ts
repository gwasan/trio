import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { commentProblems } from "../../../platform/gate/src/check-comments.ts";
import { dynamicBypassProblems } from "../../../platform/gate/src/check-dynamic.ts";
import { scriptDriftProblems } from "../../../platform/gate/src/script-drift.ts";
import { addTeam } from "../src/add-team.ts";
import { check } from "../src/check.ts";
import { main } from "../src/cli.ts";
import { createApp } from "../src/new-app.ts";
import { trioRootFrom } from "../src/version.ts";

const trio = trioRootFrom(import.meta.url);

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "trio-stack-app-"));
}

test("plain stays the default and an unknown stack is refused", async () => {
  const dir = tempDir();
  try {
    assert.equal(createApp(dir), 0);
    assert.equal(existsSync(join(dir, "turbo.json")), true);
    const turboBefore = readFileSync(join(dir, "turbo.json"), "utf8");
    assert.equal(addTeam("payments", dir), 0);
    assert.equal(readFileSync(join(dir, "turbo.json"), "utf8"), turboBefore);
    rmSync(join(dir, "turbo.json"));
    assert.equal(addTeam("ledger", dir), 0);
    assert.equal(readFileSync(join(dir, "turbo.json"), "utf8"), turboBefore);
    const team = readFileSync(join(dir, "config/teams/payments/team.yaml"), "utf8");
    assert.match(team, /^team: payments\n/);
    assert.equal(team.includes("stack:"), false);
    assert.equal(addTeam("other", dir, "nope"), 1);
    await assert.rejects(async () => main(["add-team", "other", "--stack", "--dir", dir]), /Fix: --stack needs a profile id/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("one team can use nextjs for web and nestjs for api", async () => {
  const dir = tempDir();
  const errors: string[] = [];
  const writeError = console.error;
  console.error = (...args: unknown[]) => {
    errors.push(args.map((arg) => String(arg)).join(" "));
  };
  try {
    assert.equal(createApp(dir), 0);
    await assert.rejects(
      () => main(["add", "team", "orders", "--stack", "nextjs", "--stack", "nestjs", "--dir", dir]),
      /Fix: --stack was given more than once/,
    );
    assert.equal(existsSync(join(dir, "config/teams/orders")), false);
    await assert.rejects(
      () => main(["add", "team", "orders", "--stack", "nextjs", "--api-stack", "nestjs", "--dir", dir]),
      /Fix: pass --stack, or --web-stack and --api-stack/,
    );
    assert.equal(existsSync(join(dir, "config/teams/orders")), false);
    assert.equal(await main(["add", "team", "payments", "--web-stack", "nextjs", "--api-stack", "nestjs", "--dir", dir]), 0);
    const yaml = readFileSync(join(dir, "config/teams/payments/team.yaml"), "utf8");
    assert.match(yaml, /^team: payments\nstack:\n {2}web: nextjs\n {2}api: nestjs\n/);
    assert.equal(existsSync(join(dir, "apps/payments/web/app/page.tsx")), true);
    assert.equal(existsSync(join(dir, "apps/payments/web/src/public.ts")), true);
    assert.equal(existsSync(join(dir, "apps/payments/api/src/main.ts")), true);
    assert.equal(existsSync(join(dir, "apps/payments/api/src/public.ts")), true);
    assert.match(readFileSync(join(dir, "apps/payments/api/openapi.yaml"), "utf8"), /openapi:/);
    const web = JSON.parse(readFileSync(join(dir, "apps/payments/web/package.json"), "utf8")) as { scripts: Record<string, string> };
    const api = JSON.parse(readFileSync(join(dir, "apps/payments/api/package.json"), "utf8")) as { scripts: Record<string, string> };
    assert.equal(web.scripts["build:framework"], "next build");
    assert.equal(api.scripts["build:framework"], "nest build");
    assert.match(web.scripts.build ?? "", /^tsc --noEmit/);
    assert.match(api.scripts.build ?? "", /^tsc --noEmit/);
    errors.length = 0;
    assert.equal(await main(["add", "team", "catalog", "--web-stack", "nestjs", "--dir", dir]), 1);
    assert.match(errors.join("\n"), /Fix: stack nestjs applies to api/);
    assert.equal(existsSync(join(dir, "config/teams/catalog")), false);
    assert.equal(await main(["add", "team", "catalog", "--stack", "nextjs,nestjs", "--dir", dir]), 1);
    assert.equal(existsSync(join(dir, "config/teams/catalog")), false);
  } finally {
    console.error = writeError;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a nextjs screen and a nestjs api pass the gate, and a boundary or cross-team edit fails", { timeout: 180_000 }, async () => {
  const dir = tempDir();
  const link = join(dir, "node_modules/trio");
  const types = join(dir, "node_modules/@types/node");
  const previous = process.env.TRIO_JSONSCHEMA_BIN;
  try {
    assert.equal(createApp(dir), 0);
    mkdirSync(join(dir, "node_modules/@types"), { recursive: true });
    symlinkSync(trio, link, "dir");
    symlinkSync(join(trio, "node_modules/@types/node"), types, "dir");
    assert.equal(addTeam("payments", dir), 0);
    assert.equal(await main(["add-team", "ledger", "--stack", "nextjs", "--dir", dir]), 0);
    assert.equal(await main(["add", "team", "billing", "--stack", "nestjs", "--dir", dir]), 0);
    assert.equal(existsSync(join(dir, "apps/ledger/web/app/page.tsx")), true);
    assert.equal(existsSync(join(dir, "apps/ledger/web/next.config.mjs")), true);
    assert.equal(existsSync(join(dir, "apps/ledger/web/src/env.ts")), true);
    assert.equal(existsSync(join(dir, "apps/ledger/web/public/icon.png")), true);
    assert.equal(existsSync(join(dir, "apps/billing/api/src/main.ts")), true);
    assert.equal(existsSync(join(dir, "apps/billing/api/src/env.ts")), true);
    assert.match(readFileSync(join(dir, "config/teams/ledger/team.yaml"), "utf8"), /stack: nextjs/);
    assert.match(readFileSync(join(dir, "config/teams/billing/team.yaml"), "utf8"), /stack: nestjs/);
    assert.match(readFileSync(join(dir, "apps/billing/api/openapi.yaml"), "utf8"), /\/health/);
    assert.equal(readFileSync(join(dir, "apps/ledger/web/src/index.ts"), "utf8").includes("{{team}}"), false);
    const tasks = JSON.parse(readFileSync(join(dir, "turbo.json"), "utf8")) as { tasks?: Record<string, unknown> };
    for (const task of ["build", "test", "lint", "typecheck"]) assert.ok(tasks.tasks?.[task], task);
    const plainApi = JSON.parse(readFileSync(join(dir, "apps/payments/api/package.json"), "utf8")) as { scripts: Record<string, string> };
    assert.match(plainApi.scripts.build ?? "", /^tsc --noEmit/);
    const nextScreen = JSON.parse(readFileSync(join(dir, "apps/ledger/web/package.json"), "utf8")) as { scripts: Record<string, string> };
    assert.equal(nextScreen.scripts["build:framework"], "next build");
    assert.match(nextScreen.scripts.build ?? "", /^tsc --noEmit/);
    const nestApi = JSON.parse(readFileSync(join(dir, "apps/billing/api/package.json"), "utf8")) as { scripts: Record<string, string> };
    assert.equal(nestApi.scripts["build:framework"], "nest build");
    const schema = join(trio, ".venv/bin/check-jsonschema");
    if (existsSync(schema)) process.env.TRIO_JSONSCHEMA_BIN = schema;
    const lines: string[] = [];
    const log = console.log;
    console.log = (...args: unknown[]) => {
      lines.push(args.map((arg) => String(arg)).join(" "));
      log(...args);
    };
    try {
      assert.equal(check(dir), 0);
    } finally {
      console.log = log;
    }
    assert.ok(lines.some((line) => line.startsWith("turbo: test lint typecheck build")), lines.join("\n"));
    assert.ok(lines.includes("turbo: ok"));

    const page = join(dir, "apps/ledger/web/app/page.tsx");
    const original = readFileSync(page, "utf8");
    writeFileSync(page, `${original}\nexport const host = process.env.HOST;\n`);
    const envProblems = dynamicBypassProblems(dir, trio);
    assert.ok(
      envProblems.some((line) => line.startsWith("Fix:") && line.includes("process.env") && line.includes("src/env.ts")),
      envProblems.join("\n"),
    );
    writeFileSync(
      page,
      `import { listenPort } from "../../../billing/api/src/env.ts";\n${original}\nexport const probe = listenPort;\n`,
    );
    const cross = dynamicBypassProblems(dir, trio);
    assert.ok(
      cross.some((line) => line.startsWith("Fix:") && line.includes("src/env.ts")),
      cross.join("\n"),
    );
    const cruise = spawnSync(
      join(trio, "node_modules/.bin/depcruise"),
      ["--config", join(trio, "platform/lint/dependency-cruiser.cjs"), "--output-type", "err-long", "apps"],
      { cwd: dir, encoding: "utf8", env: { ...process.env, TRIO_CHECK_ROOT: dir } },
    );
    const cruiseOutput = `${cruise.stdout ?? ""}\n${cruise.stderr ?? ""}`;
    assert.notEqual(cruise.status, 0, cruiseOutput);
    assert.match(cruiseOutput, /Fix: import the other team only through src\/public\.ts/);
    writeFileSync(page, `${original}\n// hand edited\n`);
    const comments = commentProblems(dir);
    assert.ok(comments.some((line) => line.startsWith("Fix:") && line.includes("has a comment")), comments.join("\n"));
    writeFileSync(page, `/* SPDX-License-Identifier: MIT */\n${original}`);
    assert.equal(commentProblems(dir).length, 0);
    writeFileSync(page, original);
    const pkgPath = join(dir, "apps/billing/api/package.json");
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { scripts: Record<string, string> };
    pkg.scripts.test = "echo hand-edited";
    writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);
    const drift = scriptDriftProblems(dir);
    assert.ok(
      drift.some((line) => line.startsWith("Fix:") && line.includes("scripts do not match")),
      drift.join("\n"),
    );
  } finally {
    if (previous === undefined) delete process.env.TRIO_JSONSCHEMA_BIN;
    else process.env.TRIO_JSONSCHEMA_BIN = previous;
    rmSync(link, { force: true });
    rmSync(types, { force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});
