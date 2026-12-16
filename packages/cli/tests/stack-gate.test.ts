import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { dynamicBypassProblems } from "../../../platform/gate/src/check-dynamic.ts";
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
    assert.equal(existsSync(join(dir, "screens/ledger/app/page.tsx")), true);
    assert.equal(existsSync(join(dir, "screens/ledger/next.config.mjs")), true);
    assert.equal(existsSync(join(dir, "screens/ledger/src/env.ts")), true);
    assert.equal(existsSync(join(dir, "screens/ledger/public/icon.png")), true);
    assert.equal(existsSync(join(dir, "apis/billing/src/main.ts")), true);
    assert.equal(existsSync(join(dir, "apis/billing/src/env.ts")), true);
    assert.match(readFileSync(join(dir, "config/teams/ledger/team.yaml"), "utf8"), /stack: nextjs/);
    assert.match(readFileSync(join(dir, "config/teams/billing/team.yaml"), "utf8"), /stack: nestjs/);
    assert.match(readFileSync(join(dir, "apis/billing/openapi.yaml"), "utf8"), /\/health/);
    assert.equal(readFileSync(join(dir, "screens/ledger/src/index.ts"), "utf8").includes("{{team}}"), false);
    const tasks = JSON.parse(readFileSync(join(dir, "turbo.json"), "utf8")) as { tasks?: Record<string, unknown> };
    for (const task of ["build", "test", "lint", "typecheck"]) assert.ok(tasks.tasks?.[task], task);
    const plainApi = JSON.parse(readFileSync(join(dir, "apis/payments/package.json"), "utf8")) as { scripts: Record<string, string> };
    assert.match(plainApi.scripts.build ?? "", /^tsc --noEmit/);
    const nextScreen = JSON.parse(readFileSync(join(dir, "screens/ledger/package.json"), "utf8")) as { scripts: Record<string, string> };
    assert.equal(nextScreen.scripts["build:framework"], "next build");
    assert.match(nextScreen.scripts.build ?? "", /^tsc --noEmit/);
    const nestApi = JSON.parse(readFileSync(join(dir, "apis/billing/package.json"), "utf8")) as { scripts: Record<string, string> };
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

    const page = join(dir, "screens/ledger/app/page.tsx");
    const original = readFileSync(page, "utf8");
    writeFileSync(page, `${original}\nexport const host = process.env.HOST;\n`);
    const envProblems = dynamicBypassProblems(dir, trio);
    assert.ok(
      envProblems.some((line) => line.startsWith("Fix:") && line.includes("process.env") && line.includes("src/env.ts")),
      envProblems.join("\n"),
    );
    writeFileSync(
      page,
      `import { health } from "../../../apis/billing/src/main.ts";\n${original}\nexport const probe = health;\n`,
    );
    const cross = dynamicBypassProblems(dir, trio);
    assert.ok(
      cross.some((line) => line.startsWith("Fix:") && line.includes("apis/billing/src/main.ts")),
      cross.join("\n"),
    );
  } finally {
    if (previous === undefined) delete process.env.TRIO_JSONSCHEMA_BIN;
    else process.env.TRIO_JSONSCHEMA_BIN = previous;
    rmSync(link, { force: true });
    rmSync(types, { force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});
