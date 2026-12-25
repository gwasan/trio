import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

const tag = process.env.GITHUB_REF_NAME ?? "";
const version = (JSON.parse(readFileSync("package.json", "utf8")) as { version?: string }).version;
if (tag !== `v${version}`) {
  console.error(`Fix: tag ${tag} must be v${version} to match package.json.`);
  process.exit(1);
}
console.log(`tag ${tag} matches package ${version}`);

if (!process.argv.includes("--main-ci")) process.exit(0);

const sha = process.env.GITHUB_SHA ?? spawnSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
const fetched = spawnSync("git", ["fetch", "origin", "main"], { encoding: "utf8" });
if (fetched.status !== 0) {
  console.error("Fix: could not fetch origin/main to verify the tagged commit.");
  process.exit(1);
}
const ancestor = spawnSync("git", ["merge-base", "--is-ancestor", sha, "origin/main"], { encoding: "utf8" });
if (ancestor.status !== 0) {
  console.error(`Fix: tagged commit ${sha} is not on origin/main.`);
  process.exit(1);
}

const repo = process.env.GITHUB_REPOSITORY ?? "";
if (repo === "") {
  console.error("Fix: GITHUB_REPOSITORY is required to verify green CI.");
  process.exit(1);
}
const checks = spawnSync(
  "gh",
  ["api", `repos/${repo}/commits/${sha}/check-runs`, "--jq", ".check_runs"],
  { encoding: "utf8" },
);
if (checks.status !== 0) {
  console.error(`Fix: could not read CI check runs for ${sha}.`);
  process.exit(1);
}
let runs: { name?: string; conclusion?: string }[] = [];
try {
  runs = JSON.parse(checks.stdout) as { name?: string; conclusion?: string }[];
} catch {
  console.error("Fix: CI check runs were not valid JSON.");
  process.exit(1);
}
const gate = runs.find((run) => run.name === "gate");
if (gate === undefined || gate.conclusion !== "success") {
  console.error(`Fix: tagged commit ${sha} does not have a successful gate check on main.`);
  process.exit(1);
}
console.log(`tagged commit ${sha} is on origin/main with green gate CI`);
