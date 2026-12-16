import { existsSync, path, readdirSync, statSync } from "../scheduler.js";
import type { AcceptanceCheck } from "../state-machine.js";

const roots = ["apis", "screens"] as const;

function listTests(dir: string, found: string[]): void {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const absolute = path.join(dir, name);
    if (statSync(absolute).isDirectory()) {
      listTests(absolute, found);
      continue;
    }
    if (name.endsWith(".test.ts") || name.endsWith(".spec.ts")) found.push(absolute);
  }
}

export interface TestPlan {
  files: string[];
  missing: string[];
}

/**
 * Every test that already exists for the team, plus each named check.
 * A named check whose file is absent is missing, not skipped.
 */
export function planTeamTests(root: string, team: string, checks: readonly Pick<AcceptanceCheck, "test">[]): TestPlan {
  const files: string[] = [];
  for (const area of roots) listTests(path.join(root, area, team, "tests"), files);
  const missing: string[] = [];
  for (const check of checks) {
    const absolute = path.join(root, check.test);
    if (!existsSync(absolute)) missing.push(check.test);
    else if (!files.includes(absolute)) files.push(absolute);
  }
  files.sort();
  return { files, missing };
}

/** node:test for unit files, Playwright for specs. */
export function commandForTest(file: string): string[] {
  if (file.endsWith(".spec.ts")) return ["node", "node_modules/@playwright/test/cli.js", "test", file, "--reporter=list"];
  return ["node", "--experimental-strip-types", "--test", file];
}
