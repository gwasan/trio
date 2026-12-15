import { existsSync } from "node:fs";
import { join } from "node:path";

import { REQUIRED_TEAMS } from "./teams.ts";

const required = [
  "apis/{team}/package.json",
  "apis/{team}/tsconfig.json",
  "apis/{team}/openapi.yaml",
  "apis/{team}/src/index.ts",
  "screens/{team}/package.json",
  "screens/{team}/tsconfig.json",
  "screens/{team}/src/index.ts",
  "config/teams/{team}/team.yaml",
  "config/teams/{team}/routines.yaml",
  "specs/{team}/.gitkeep",
];

export function layoutProblems(root: string): string[] {
  const problems: string[] = [];
  for (const team of REQUIRED_TEAMS) {
    for (const pattern of required) {
      const relative = pattern.replaceAll("{team}", team);
      if (!existsSync(join(root, relative))) {
        problems.push(
          `Fix: ${relative} is missing. Copy the orders team folder and add config/teams/${team}.`,
        );
      }
    }
  }
  return problems;
}
