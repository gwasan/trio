#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("1.0.0-scripted"); process.exit(0); }
const root = args[args.indexOf("--dir") + 1] || process.cwd();
const evidence = process.env.TRIO_FAKE_EVIDENCE;
const scenario = process.env.TRIO_SCRIPTED_SCENARIO || "fresh";
const log = (value) => fs.appendFileSync(path.join(evidence, "builder.jsonl"), JSON.stringify(value) + "\n");
const continuation = args.includes("--continue");
const initialHead = spawnSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).stdout.trim();
log({ event: "turn", scenario, continuation, head: initialHead, prompt: String(args[args.length - 1]), promptStart: String(args[args.length - 1]).slice(0, 400) });
function run(name, argv) {
  const result = spawnSync(name, argv, { cwd: root, encoding: "utf8", env: process.env, timeout: 300000, maxBuffer: 64 * 1024 * 1024 });
  const output = String(result.stdout || "") + String(result.stderr || "");
  log({ event: "command", command: name + " " + argv.join(" "), status: result.status, output: output.slice(-12000) });
  return result;
}
function changeHome() {
  tagExistingJourneys();
  const page = path.join(root, "apps/truecontact-web/app/page.tsx");
  const before = fs.readFileSync(page, "utf8");
  const original = "Save and see your changes instantly.";
  if (!before.includes(original)) { console.error("Expected page text was not found."); process.exit(1); }
  fs.writeFileSync(page, before.replace(original, "TrueContact plumbing check is visible."));
  const spec = [
    'import { expect, test } from "@playwright/test";',
    '',
    'test("home page shows the updated TrueContact text on desktop and mobile", { tag: ' + tagLiteral() + ' }, async ({ page }, info) => {',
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
}

function recordedIds() {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(root, ".git", "trio-acceptance.json"), "utf8"));
    if (Array.isArray(parsed.ids) && parsed.ids.length > 0) return parsed.ids;
  } catch {}
  return ["AC1"];
}
function tagLiteral() {
  const ids = recordedIds().map((id) => JSON.stringify("@" + id));
  return ids.length === 1 ? ids[0] : "[" + ids.join(", ") + "]";
}
function tagExistingJourneys() {
  const file = path.join(root, "apps/truecontact-web/tests/home.spec.ts");
  if (!fs.existsSync(file)) return;
  const text = fs.readFileSync(file, "utf8");
  if (text.includes("@AC1")) return;
  const marker = 'import { expect, test } from "@playwright/test";';
  const at = text.indexOf(marker);
  if (at < 0) throw new Error("Playwright import missing from existing journey");
  const end = at + marker.length;
  fs.writeFileSync(file, text.slice(0, end) + "\n\ntest.describe(\"Existing home page\", { tag: " + tagLiteral() + " }, () => {" + text.slice(end) + "\n});\n");
}

function gateCommands() {
  for (const command of [["install", "--frozen-lockfile"], ["run", "build"], ["run", "check-types"], ["run", "lint"], ["run", "test"], ["run", "test:e2e"], ["run", "gate"]]) {
    const result = run("pnpm", command);
    if (result.status !== 0) { console.error(String(result.stdout || "") + String(result.stderr || "")); process.exit(1); }
  }
}
if (scenario === "stamp" && !continuation) {
  changeHome();
  console.log("Scripted builder changed the home page and left the gate stamp for the retry.");
  process.exit(0);
}
if (scenario === "stamp" && continuation) {
  log({ event: "retry", output: String(args[args.length - 1]) });
  gateCommands();
  console.log("Scripted builder ran the gate after the stamp refusal.");
  process.exit(0);
}
if ((scenario === "refactor" || scenario === "refactor-marked") && continuation) {
  log({ event: "retry", output: String(args[args.length - 1]) });
  process.exit(0);
}
if (continuation) {
  log({ event: "retry", output: String(args[args.length - 1]) });
  console.error("Scripted builder did not expect a continuation.");
  process.exit(1);
}
if (scenario === "refactor" || scenario === "refactor-marked") {
  if (scenario === "refactor-marked") tagExistingJourneys();
  const page = path.join(root, "apps/truecontact-web/app/page.tsx");
  const before = fs.readFileSync(page, "utf8");
  if (!before.includes("ThemeImage")) { console.error("Expected ThemeImage was not found."); process.exit(1); }
  fs.writeFileSync(page, before.replaceAll("ThemeImage", "ThemeLogo"));
  const diff = spawnSync("git", ["diff", "--", "apps/truecontact-web/app/page.tsx"], { cwd: root, encoding: "utf8" }).stdout;
  fs.writeFileSync(path.join(evidence, "refactor.diff"), diff);
  const install = run("pnpm", ["install", "--frozen-lockfile"]);
  if (install.status !== 0) process.exit(1);
  const gate = run("pnpm", ["run", "gate"]);
  if (scenario === "refactor-marked" && gate.status !== 0) process.exit(1);
  if (scenario === "refactor") {
    const index = path.join(root, ".git", "trio-fixture-index");
    const env = { ...process.env, GIT_INDEX_FILE: index };
    const added = spawnSync("git", ["add", "-A", "--", "."], { cwd: root, encoding: "utf8", env });
    const tree = spawnSync("git", ["write-tree"], { cwd: root, encoding: "utf8", env });
    fs.rmSync(index, { force: true });
    if (added.status !== 0 || tree.status !== 0) process.exit(1);
    fs.writeFileSync(path.join(root, ".git", "trio-gate-pass"), tree.stdout.trim() + "\n");
    log({ event: "isolated-stamp", tree: tree.stdout.trim() });
  }
  process.exit(0);
}
changeHome();
if (scenario === "amend") {
  run("git", ["add", "-A"]);
  run("git", ["-c", "user.name=Trio Engineer", "-c", "user.email=trio@localhost", "commit", "-m", "scripted first commit"]);
  const previous = spawnSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).stdout.trim();
  run("git", ["add", "-A"]);
  run("git", ["-c", "user.name=Trio Engineer", "-c", "user.email=trio@localhost", "commit", "--amend", "-m", "scripted amended commit"]);
  const amended = spawnSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).stdout.trim();
  log({ event: "amend", previous, head: amended });
}
gateCommands();
console.log("Scripted builder finished scenario " + scenario + ".");
if (scenario === "cost-cap") {
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(path.join(process.env.TRIO_COST_CONTROL_DIR, "usage.db"));
  db.exec("create table if not exists part (data text)");
  db.prepare("insert into part(data) values (?)").run(JSON.stringify({ type: "step-finish", tokens: { input: 4000000, output: 0 } }));
  db.close();
  log({ event: "cost-cap" });
  setTimeout(() => {
    log({ event: "extra-call" });
    fs.appendFileSync(path.join(root, "apps/truecontact-web/app/page.tsx"), String.fromCharCode(10));
    process.exit(0);
  }, 3000);
}
