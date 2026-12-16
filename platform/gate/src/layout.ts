import { existsSync } from "node:fs";
import { join } from "node:path";

import { areaRules, readTeamStack } from "./stack-profile.ts";
import { approvedTeams } from "./teams.ts";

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
  for (const team of approvedTeams(root)) {
    for (const pattern of required) {
      const relative = pattern.replaceAll("{team}", team);
      if (!existsSync(join(root, relative))) {
        problems.push(`Fix: ${relative} is missing. Run trio add team ${team}.`);
      }
    }
    const stack = readTeamStack(root, team);
    for (const area of ["apis", "screens"] as const) {
      const rules = areaRules(stack, area);
      for (const entry of rules.entries.required) {
        if (entry === "src/index.ts") continue;
        const relative = `${area}/${team}/${entry}`;
        if (!existsSync(join(root, relative))) {
          problems.push(
            `Fix: ${relative} is missing. The ${stack} profile requires it. Run trio add team ${team} --stack ${stack}.`,
          );
        }
      }
      if (rules.entries.oneOf.length === 0) continue;
      const present = rules.entries.oneOf.some((dir) => existsSync(join(root, area, team, dir)));
      if (!present) {
        problems.push(
          `Fix: ${area}/${team} needs one of ${rules.entries.oneOf.join(", ")}. The ${stack} profile requires that directory. Run trio add team ${team} --stack ${stack}.`,
        );
      }
    }
  }
  return problems;
}
