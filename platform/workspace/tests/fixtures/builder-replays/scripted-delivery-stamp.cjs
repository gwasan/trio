#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("1.0.0-scripted"); process.exit(0); }
const root = args[args.indexOf("--dir") + 1];
const evidence = process.env.TRIO_STAMP_EVIDENCE;
const mode = process.env.TRIO_STAMP_MODE;
const logPath = path.join(evidence, "turns.jsonl");
const previous = fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean).length : 0;
fs.appendFileSync(logPath, JSON.stringify({ prompt: args[args.length - 1], continuation: args.includes("--continue") }) + "\n");
function run(name, argv, allowFailure = false) {
  const result = spawnSync(name, argv, { cwd: root, encoding: "utf8", env: process.env, timeout: 600000, maxBuffer: 64 * 1024 * 1024 });
  if (!allowFailure && result.status !== 0) {
    fs.writeFileSync(path.join(evidence, "failure.log"), String(result.stdout || "") + String(result.stderr || ""));
    process.exit(1);
  }
  return result;
}
if (previous === 0) {
  run("git", ["-c", "apply.whitespace=nowarn", "apply", "--3way", "--exclude=.trio/*", path.join(__dirname, "sixth-094cc77.patch")], true);
  const conflicts = run("git", ["diff", "--name-only", "--diff-filter=U"]).stdout.trim().split("\n").filter(Boolean);
  for (const file of conflicts) {
    run("git", ["checkout", "--theirs", "--", file]);
    run("git", ["add", "--", file]);
  }
  process.exit(0);
}
if (mode === "refuse") process.exit(0);
run("git", ["reset", "--hard", "HEAD"]);
run("git", ["clean", "-fd"]);
const scripted = spawnSync(process.execPath, [path.join(__dirname, "scripted-builder.cjs"), ...args.filter((arg) => arg !== "--continue")], {
  cwd: root, encoding: "utf8", env: { ...process.env, TRIO_FAKE_EVIDENCE: evidence }, timeout: 600000, maxBuffer: 64 * 1024 * 1024,
});
fs.writeFileSync(path.join(evidence, "passing-builder.log"), String(scripted.stdout || "") + String(scripted.stderr || ""));
process.exit(scripted.status ?? 1);
