import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { areaRules, expectedScripts, readTeamStack } from "./stack-profile.ts";
import { TEAM_NAME } from "./teams.ts";

function sameScripts(actual: Readonly<Record<string, string>>, expected: Readonly<Record<string, string>>): boolean {
  const actualKeys = Object.keys(actual).sort();
  const expectedKeys = Object.keys(expected).sort();
  if (actualKeys.length !== expectedKeys.length) return false;
  return actualKeys.every((key, index) => key === expectedKeys[index] && actual[key] === expected[key]);
}

function scriptsOf(parsed: unknown): Readonly<Record<string, string>> | undefined {
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const scripts = (parsed as { scripts?: unknown }).scripts;
  if (scripts === undefined) return {};
  if (typeof scripts !== "object" || scripts === null || Array.isArray(scripts)) return undefined;
  const record: Record<string, string> = {};
  for (const [key, value] of Object.entries(scripts)) {
    if (typeof value !== "string") return undefined;
    record[key] = value;
  }
  return record;
}

export function scriptDriftProblems(root: string): string[] {
  const apps = join(root, "apps");
  if (!existsSync(apps)) return [];
  const problems: string[] = [];
  for (const team of readdirSync(apps).sort()) {
    if (!TEAM_NAME.test(team) || !statSync(join(apps, team)).isDirectory()) continue;
    for (const area of ["api", "web"] as const) {
      const stack = readTeamStack(root, team, area);
      const file = join(apps, team, area, "package.json");
      if (!existsSync(file) || !statSync(file).isFile()) continue;
      const rel = `apps/${team}/${area}/package.json`;
      let parsed: unknown;
      try {
        parsed = JSON.parse(readFileSync(file, "utf8"));
      } catch {
        problems.push(`Fix: ${rel} is not valid JSON.`);
        continue;
      }
      const scripts = scriptsOf(parsed);
      if (scripts === undefined) {
        problems.push(`Fix: ${rel} scripts must be strings. The gate generates them from the stack profile.`);
        continue;
      }
      if (sameScripts(scripts, expectedScripts(areaRules(stack, area)))) continue;
      problems.push(
        `Fix: ${rel} scripts do not match the stack profile. The gate generates test, lint, typecheck, and build. Restore the generated scripts.`,
      );
    }
  }
  return problems;
}
