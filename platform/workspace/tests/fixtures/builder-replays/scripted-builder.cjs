#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("1.0.0-scripted"); process.exit(0); }
const root = args[args.indexOf("--dir") + 1] || process.cwd();
const evidence = process.env.TRIO_FAKE_EVIDENCE;
const log = (value) => fs.appendFileSync(path.join(evidence, "builder.jsonl"), JSON.stringify(value) + "\n");
log({ event: "turn", continuation: args.includes("--continue"), promptStart: String(args[args.length - 1]).slice(0, 200) });
if (args.includes("--continue")) {
  log({ event: "retry", output: String(args[args.length - 1]) });
  console.error("Scripted builder allows only one turn.");
  process.exit(1);
}
const page = path.join(root, "apps/truecontact-web/app/page.tsx");
const before = fs.readFileSync(page, "utf8");
const original = "Save and see your changes instantly.";
if (!before.includes(original)) { console.error("Expected page text was not found."); process.exit(1); }
fs.writeFileSync(page, before.replace(original, "TrueContact plumbing check is visible."));
const spec = [
  'import { expect, test } from "@playwright/test";',
  '',
  'test("home page shows the updated TrueContact text on desktop and mobile", { tag: "@AC1" }, async ({ page }, info) => {',
  '  await page.goto("/");',
  '  const text = page.getByText("TrueContact plumbing check is visible.", { exact: true });',
  '  await expect(text).toBeVisible();',
  '  const width = info.project.name === "mobile-390" ? 390 : 1280;',
  '  expect(page.viewportSize()?.width).toBe(width);',
  '  await page.setViewportSize({ width: 390, height: 844 });',
  '  await expect(text).toBeInViewport();',
  '});',
  ''
].join("\n");
fs.mkdirSync(path.join(root, "apps/truecontact-web/tests"), { recursive: true });
fs.writeFileSync(path.join(root, "apps/truecontact-web/tests/plumbing.spec.ts"), spec);
for (const command of [["install", "--frozen-lockfile"], ["run", "build"], ["run", "check-types"], ["run", "lint"], ["run", "test"], ["run", "test:e2e"], ["run", "gate"]]) {
  const result = spawnSync("pnpm", command, { cwd: root, encoding: "utf8", env: process.env, timeout: 300000, maxBuffer: 64 * 1024 * 1024 });
  const output = String(result.stdout || "") + String(result.stderr || "");
  log({ event: "command", command: "pnpm " + command.join(" "), status: result.status, output: output.slice(-12000) });
  if (result.status !== 0) { console.error(output.slice(-4000)); process.exit(1); }
}
const status = spawnSync("git", ["status", "--porcelain", "--untracked-files=all"], { cwd: root, encoding: "utf8" });
log({ event: "status", status: status.stdout });
console.log("Scripted builder changed the home page text and added its journey.");
