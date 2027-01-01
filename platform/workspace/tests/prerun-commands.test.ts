import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { ensureBaselineJourney, preRunProductGate } from "../src/scaffold-prepare.ts";
import { prepareRecordedBaseline, recordedCheckout, recordedCommits } from "./recorded-baseline.ts";

const recorded = recordedCheckout(recordedCommits.prepared5, true);
const fresh = recordedCheckout(recordedCommits.prepared6, true);
prepareRecordedBaseline(fresh);

let oldResult: { ok: boolean; findings: string[] };
let newResult: { ok: boolean; findings: string[] };

before(async () => {
  assert.equal(spawnSync("git", ["rev-parse", "--short=7", "HEAD"], { cwd: recorded, encoding: "utf8" }).stdout.trim(), "8f14ba2");
  oldResult = await preRunProductGate(recorded);
  newResult = await preRunProductGate(fresh);
}, { timeout: 1200000 });

test("prepare turns the recorded undiscoverable journey into a spec that Playwright projects run", () => {
  assert.equal(existsSync(join(recorded, "apps/truecontact-web/tests/home.journey.ts")), true);
  const dir = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "trio-playwright-prepare-"));
  try {
    const app = join(dir, "apps/truecontact-web");
    mkdirSync(join(app, "tests"), { recursive: true });
    for (const file of ["package.json", "pnpm-workspace.yaml", "turbo.json", "apps/truecontact-web/package.json", "apps/truecontact-web/tests/home.journey.ts", "apps/truecontact-api/package.json"]) {
      cpSync(join(recorded, file), join(dir, file));
    }
    const previous = spawnSync(process.execPath, [join(recorded, "apps/truecontact-web/node_modules/@playwright/test/cli.js"), "test", "--list"], {
      cwd: join(recorded, "apps/truecontact-web"), encoding: "utf8",
    });
    assert.match(String(previous.stdout) + String(previous.stderr), /No tests found/);

    ensureBaselineJourney(dir);
    assert.equal(existsSync(join(app, "tests/home.journey.ts")), false);
    assert.equal(existsSync(join(app, "tests/home.spec.ts")), true);
    mkdirSync(join(app, "node_modules/@playwright"), { recursive: true });
    symlinkSync(join(recorded, "apps/truecontact-web/node_modules/@playwright/test"), join(app, "node_modules/@playwright/test"));
    const listed = spawnSync(process.execPath, [join(app, "node_modules/@playwright/test/cli.js"), "test", "--list"], { cwd: app, encoding: "utf8" });
    const out = String(listed.stdout) + String(listed.stderr);
    assert.equal(listed.status, 0, out);
    assert.match(out, /desktop-1280/);
    assert.match(out, /mobile-390/);
    const config = readFileSync(join(app, "playwright.config.ts"), "utf8");
    assert.match(config, /webServer/);
    assert.match(config, /next start/);
    const pkg = JSON.parse(readFileSync(join(app, "package.json"), "utf8")) as { scripts: Record<string, string> };
    assert.equal(pkg.scripts.test, "playwright test");
    assert.equal(pkg.scripts["test:e2e"], "playwright test");
    const turbo = JSON.parse(readFileSync(join(dir, "turbo.json"), "utf8")) as { tasks: Record<string, unknown> };
    assert.notEqual(turbo.tasks["test:e2e"], undefined);
    assert.notEqual(turbo.tasks["web#test"], undefined);
    const oldText = oldResult.findings.join("\n");
    assert.match(oldText, /Playwright does not discover journey tests in apps\/truecontact-web/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pre-run check refuses baseline 8f14ba2 and passes the newly prepared baseline with a clean tree", () => {
  assert.equal(oldResult.ok, false);
  assert.ok(oldResult.findings.length > 0);
  assert.equal(newResult.ok, true, newResult.findings.join(String.fromCharCode(10)));
});

after(() => {});
