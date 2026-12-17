import { readFileSync } from "node:fs";

import { loadConfig } from "./read-config.mjs";
import { probeDeployment, smokeChecklist, smokeProblems } from "../../template/app/deploy/app-stack.mjs";

function argument(name) {
  const index = process.argv.indexOf(name);
  if (index === -1) return "";
  return process.argv[index + 1] ?? "";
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

for (const line of smokeChecklist(config.teams)) console.log(line);
const checks = await probeDeployment({ baseUrl, teams: config.teams, fetchImpl: fetch });
const problems = smokeProblems(checks);
if (problems.length > 0) {
  for (const problem of problems) console.error(problem);
  process.exit(1);
}
