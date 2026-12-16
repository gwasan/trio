#!/usr/bin/env node
import { spawnSync } from "node:child_process";

const command = process.argv[2];
if (command !== "check") {
  console.error("Fix: run trio check. GitHub CI remains the final word.");
  process.exit(1);
}

const steps = ["lint", "typecheck", "boundaries", "test", "config:check", "ownership"];
for (const step of steps) {
  const result = spawnSync("pnpm", [step], { stdio: "inherit" });
  if ((result.status ?? 1) !== 0) process.exit(result.status ?? 1);
}

const env = { ...process.env };
delete env.CI;
delete env.PR_NUMBER;
const scope = spawnSync("pnpm", ["gate:scope"], { stdio: "inherit", env });
process.exit(scope.status ?? 1);
