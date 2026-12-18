import { readFileSync, writeSync } from "node:fs";

import { loadConfig } from "./read-config.mjs";
import { probeDeployment, smokeChecklist, smokeProblems } from "../../template/app/deploy/app-stack.mjs";

function argument(name) {
  const index = process.argv.indexOf(name);
  if (index === -1) return "";
  return process.argv[index + 1] ?? "";
}

function say(fd, line) {
  writeSync(fd, `${line}\n`);
}

const configPath = argument("--config");
const baseUrl = argument("--base-url");
if (configPath === "" || baseUrl === "") {
  console.error("Fix: smoke needs --config and --base-url.");
  process.exit(2);
}

let config;
try {
  config = loadConfig(readFileSync(configPath, "utf8"));
} catch (error) {
  console.error(error instanceof Error ? error.message : "Fix: trio.config.yaml could not be read.");
  process.exit(1);
}

const requestSeconds = Number(process.env.TRIO_SMOKE_REQUEST_TIMEOUT ?? "15");
const timeoutMs = Number.isFinite(requestSeconds) && requestSeconds > 0 ? Math.round(requestSeconds * 1000) : 15000;

for (const line of smokeChecklist(config.teams)) say(1, line);
const checks = await probeDeployment({
  baseUrl,
  teams: config.teams,
  fetchImpl: fetch,
  timeoutMs,
  onCheck: (check) => say(1, `${check.ok ? "pass" : "fail"}: ${check.label} ${check.detail}`),
});
const problems = smokeProblems(checks);
if (problems.length > 0) {
  for (const problem of problems) say(2, problem);
  process.exit(1);
}
