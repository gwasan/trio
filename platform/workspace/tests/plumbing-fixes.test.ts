import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { changedSinceSnapshot, checkoutFileSnapshot } from "../src/generate.ts";
import { attachProductGate } from "../src/product-gate.ts";
import { ensureWebDefaultFont } from "../src/scaffold-prepare.ts";
import { linkBrowserCheckers } from "./fixture-browser-checkers.ts";
import { recordedCheckout, recordedCommits, recordedPlaywrightReport } from "./recorded-baseline.ts";

const baseline = recordedCheckout(recordedCommits.prepared6);
const recorded = recordedPlaywrightReport;
const reportRel = "apps/truecontact-web/playwright-report/index.html";

function git(dir: string, ...args: string[]) {
  return spawnSync("git", args, { cwd: dir, encoding: "utf8" });
}

test("change detection ignores the recorded Playwright report that Trio treated as a hardcoded secret", () => {
  const source = recorded;
  assert.equal(existsSync(source), true, "recorded playwright report is missing");
  const report = readFileSync(source, "utf8");
  assert.match(report, /(?:AKIA|ASIA)[0-9A-Z]{16}/i);

  const dir = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "trio-ignored-change-"));
  try {
    git(dir, "init", "-q");
    cpSync(join(baseline, ".gitignore"), join(dir, ".gitignore"));
    writeFileSync(join(dir, "apps-placeholder.txt"), "baseline\n");
    mkdirSync(join(dir, "apps/truecontact-web/app"), { recursive: true });
    writeFileSync(join(dir, "apps/truecontact-web/app/page.tsx"), "export default function Home() { return null; }\n");
    git(dir, "add", "-A");
    git(dir, "-c", "user.name=t", "-c", "user.email=t@localhost", "commit", "-q", "-m", "baseline");
    const before = checkoutFileSnapshot(dir);

    mkdirSync(join(dir, "apps/truecontact-web/playwright-report"), { recursive: true });
    cpSync(source, join(dir, reportRel));
    assert.equal(git(dir, "check-ignore", "-q", reportRel).status, 0);
    writeFileSync(join(dir, "apps/truecontact-web/app/page.tsx"), "export default function Home() { return <main>changed</main>; }\n");
    writeFileSync(join(dir, "product.html"), "<html><body>product</body></html>\n");

    const changed = changedSinceSnapshot(dir, before);
    assert.equal(changed.includes(reportRel), false, changed.join(", "));
    assert.equal(changed.includes("apps/truecontact-web/app/page.tsx"), true, changed.join(", "));
    assert.equal(changed.includes("product.html"), true, changed.join(", "));

    git(dir, "add", "-f", reportRel);
    const tracked = changedSinceSnapshot(dir, before);
    assert.equal(tracked.includes(reportRel), true, tracked.join(", "));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("prepare gives the web app the default body font the browser gate requires", () => {
  const dir = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "trio-default-font-"));
  try {
    const cssRel = "apps/truecontact-web/app/globals.css";
    mkdirSync(join(dir, "apps/truecontact-web/app"), { recursive: true });
    cpSync(join(baseline, "apps/truecontact-web/package.json"), join(dir, "apps/truecontact-web/package.json"));
    cpSync(join(baseline, cssRel), join(dir, cssRel));
    writeFileSync(join(dir, "turbo.json"), "{}\n");
    const before = readFileSync(join(dir, cssRel), "utf8");
    assert.equal(/body\s*\{[^}]*font-family/.test(before), false);
    const written = ensureWebDefaultFont(dir);
    assert.deepEqual(written, [cssRel]);
    const after = readFileSync(join(dir, cssRel), "utf8");
    assert.match(after, /body \{\n  font-family: system-ui, -apple-system, sans-serif;/);
    assert.equal(ensureWebDefaultFont(dir).length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the product gate finds Playwright installed in the web app and checks the rendered font", { timeout: 300000 }, () => {
  const dir = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "trio-app-playwright-"));
  try {
    git(dir, "clone", "-q", baseline, dir + "/repo");
    const repo = dir + "/repo";
    git(repo, "checkout", "-q", "-B", "main");
    git(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
    const install = spawnSync("pnpm", ["install", "--frozen-lockfile", "--prefer-offline"], { cwd: repo, encoding: "utf8", timeout: 180000 });
    assert.equal(install.status, 0, String(install.stdout) + String(install.stderr));
    linkBrowserCheckers(join(repo, "apps/truecontact-web"));
    const build = spawnSync("pnpm", ["run", "build"], { cwd: repo, encoding: "utf8", timeout: 180000, env: { ...process.env, TURBO_CONCURRENCY: "2" } });
    assert.equal(build.status, 0, String(build.stdout).slice(-2000) + String(build.stderr).slice(-2000));
    attachProductGate(repo, "nextjs");
    const gateSource = readFileSync(join(repo, "scripts/trio-product-gate.mjs"), "utf8");
    assert.match(gateSource, /createPlaywrightRequire/);
    assert.equal(existsSync(join(repo, "node_modules/playwright")), false);
    assert.equal(existsSync(join(repo, "apps/truecontact-web/node_modules/@playwright/test")), true);

    const env: NodeJS.ProcessEnv = { ...process.env, NODE_PATH: "" };
    delete env.CI;
    const gate = spawnSync(process.execPath, ["scripts/trio-product-gate.mjs"], { cwd: repo, encoding: "utf8", timeout: 180000, env });
    const out = String(gate.stdout) + String(gate.stderr);
    assert.notEqual(gate.status, 0, out);
    assert.match(out, /renders in the browser default font Times New Roman/);

    ensureWebDefaultFont(repo);
    git(repo, "add", "-A");
    git(repo, "-c", "user.name=t", "-c", "user.email=t@localhost", "commit", "-q", "-m", "default font");
    const rebuilt = spawnSync("pnpm", ["run", "build"], { cwd: repo, encoding: "utf8", timeout: 180000, env: { ...process.env, TURBO_CONCURRENCY: "2" } });
    assert.equal(rebuilt.status, 0, String(rebuilt.stdout).slice(-1500) + String(rebuilt.stderr).slice(-1500));
    const after = spawnSync(process.execPath, ["scripts/trio-product-gate.mjs"], { cwd: repo, encoding: "utf8", timeout: 180000, env });
    const afterOut = String(after.stdout) + String(after.stderr);
    assert.equal(afterOut.includes("Times New Roman"), false, afterOut.slice(-2000));
    assert.equal(afterOut.includes("contains a hardcoded secret"), false, afterOut.slice(-2000));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
