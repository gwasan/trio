import { spawnSync } from "node:child_process";
import { existsSync, globSync } from "node:fs";
import { join } from "node:path";

import { nodeTestOutputProblems, runNodeTests } from "../../../platform/gate/src/run-tests.ts";
import { areaRules, readTeamStack } from "../../../platform/gate/src/stack-profile.ts";
import { approvedTeams } from "../../../platform/gate/src/teams.ts";
import { packageTaskFilters, readWorkspacePackages } from "../../../platform/gate/src/turbo-filter.ts";

const REMOTE_CACHE_ENV = [
  "TURBO_TOKEN",
  "TURBO_TEAM",
  "TURBO_API",
  "TURBO_LOGIN",
  "TURBO_REMOTE_CACHE_SIGNATURE_KEY",
] as const;

export function turboArguments(filters: readonly string[] | undefined): string[] {
  const args = [
    "--ui=stream",
    "--no-update-notifier",
    "run",
    "test",
    "lint",
    "typecheck",
    "build",
    "--cache=local:rw",
    "--output-logs=full",
    "--log-order=stream",
    "--only",
    "--framework-inference=false",
  ];
  if (filters !== undefined) {
    for (const name of filters) args.push(`--filter=${name}`);
  }
  return args;
}

export function runPackageTasks(appRoot: string, trioRoot: string): number {
  if (!existsSync(join(appRoot, "turbo.json"))) return runDirectTests(appRoot);
  const packages = readWorkspacePackages(appRoot);
  if (packages.length === 0) {
    console.log("turbo: no packages");
    return 0;
  }
  const turbo = turboBinary(appRoot, trioRoot);
  if (turbo === undefined) {
    console.error("Fix: turbo.json is present and turbo is not installed. Add turbo to the app. The gate keeps the cache local.");
    return 1;
  }
  const filters = packageTaskFilters(appRoot, process.env);
  if (filters !== undefined && filters.length === 0) {
    console.log("turbo: no team changed. package tasks skipped");
    return 0;
  }
  const args = turboArguments(filters);
  const listed = filters === undefined ? "" : ` --filter ${filters.join(" ")}`;
  console.log(`turbo: test lint typecheck build${listed}`);
  const result = spawnSync(turbo, args, {
    cwd: appRoot,
    env: packageTaskEnv(appRoot, trioRoot),
    encoding: "utf8",
    maxBuffer: 20 * 1024 * 1024,
  });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  process.stdout.write(output);
  if (result.error !== undefined) {
    console.error(`Fix: turbo failed to start. ${result.error.message}`);
    return 1;
  }
  const problems = nodeTestOutputProblems(output);
  if (problems.length > 0) process.stderr.write(`${problems.join("\n")}\n`);
  const status = result.status ?? 1;
  if (status !== 0) return status;
  if (problems.length > 0) return 1;
  console.log("turbo: ok");
  return 0;
}

function turboBinary(appRoot: string, trioRoot: string): string | undefined {
  for (const root of [appRoot, trioRoot]) {
    const bin = join(root, "node_modules", ".bin", "turbo");
    if (existsSync(bin)) return bin;
  }
  return undefined;
}

export function packageTaskEnv(appRoot: string, trioRoot: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  const bins = [join(appRoot, "node_modules", ".bin"), join(trioRoot, "node_modules", ".bin")];
  // bin/pnpm is executable. Corepack's pnpm 12 file is not, and Turbo execs pnpm.
  if (existsSync(join(appRoot, "bin", "pnpm"))) bins.unshift(join(appRoot, "bin"));
  const prefix = bins.join(":");
  env.PATH = env.PATH === undefined || env.PATH === "" ? prefix : `${prefix}:${env.PATH}`;
  for (const key of REMOTE_CACHE_ENV) delete env[key];
  env.TURBO_TELEMETRY_DISABLED = "1";
  env.DO_NOT_TRACK = "1";
  return env;
}

function runDirectTests(appRoot: string): number {
  const discovered = appTestFiles(appRoot);
  if (discovered.status !== 0) return discovered.status;
  const files = discovered.files;
  if (files.length === 0) {
    if (approvedTeams(appRoot).length > 0) {
      console.error("Fix: the test runner found no test files.");
      return 1;
    }
    console.log("tests 0");
    return 0;
  }
  const result = runNodeTests(files);
  process.stdout.write(result.output);
  return result.status;
}

function appTestFiles(appRoot: string): { readonly files: string[]; readonly status: number } {
  const files = new Set<string>();
  for (const team of approvedTeams(appRoot)) {
    for (const area of ["api", "web"] as const) {
      const stack = readTeamStack(appRoot, team, area);
      const rules = areaRules(stack, area);
      const dir = join(appRoot, "apps", team, area);
      if (!existsSync(dir)) continue;
      if (rules.test.command === "node" && rules.test.args.includes("--test")) {
        for (const pattern of rules.test.globs) {
          for (const file of globSync(pattern, { cwd: dir })) files.add(join(dir, file));
        }
        continue;
      }
      const status = spawnSync(rules.test.command, [...rules.test.args], { cwd: dir, stdio: "inherit" }).status ?? 1;
      if (status !== 0) return { files: [...files], status };
    }
  }
  return { files: [...files].sort(), status: 0 };
}
