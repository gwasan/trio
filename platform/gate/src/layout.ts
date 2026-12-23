import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

import { externalRepoOnlyWorkspace } from "./external-workspace.ts";
import { areaRules, readTeamStack } from "./stack-profile.ts";
import { approvedTeams } from "./teams.ts";

const required = [
  "apps/{team}/api/package.json",
  "apps/{team}/api/tsconfig.json",
  "apps/{team}/api/openapi.yaml",
  "apps/{team}/api/src/index.ts",
  "apps/{team}/web/package.json",
  "apps/{team}/web/tsconfig.json",
  "apps/{team}/web/src/index.ts",
  "config/teams/{team}/team.yaml",
  "config/teams/{team}/routines.yaml",
  "specs/{team}/.gitkeep",
];

const workspaceRequired = [
  "config/teams/{team}/team.yaml",
  "config/teams/{team}/routines.yaml",
  "specs/{team}/.gitkeep",
];

const packages = ["api", "web"] as const;

export function layoutProblems(root: string): string[] {
  const problems: string[] = [...legacyLayoutProblems(root)];
  const external = externalRepoOnlyWorkspace(root);
  for (const team of approvedTeams(root)) {
    for (const pattern of external ? workspaceRequired : required) {
      const relative = pattern.replaceAll("{team}", team);
      if (!existsSync(join(root, relative))) {
        problems.push(`Fix: ${relative} is missing. Run trio add team ${team}.`);
      }
    }
    if (external) continue;
    for (const area of packages) {
      const stack = readTeamStack(root, team, area);
      const rules = areaRules(stack, area);
      for (const entry of rules.entries.required) {
        if (entry === "src/index.ts") continue;
        const relative = `apps/${team}/${area}/${entry}`;
        if (!existsSync(join(root, relative))) {
          problems.push(
            `Fix: ${relative} is missing. The ${stack} profile requires it. Run trio add team ${team} --stack ${stack}.`,
          );
        }
      }
      if (rules.entries.oneOf.length === 0) continue;
      const present = rules.entries.oneOf.some((dir) => existsSync(join(root, "apps", team, area, dir)));
      if (!present) {
        problems.push(
          `Fix: apps/${team}/${area} needs one of ${rules.entries.oneOf.join(", ")}. The ${stack} profile requires that directory. Run trio add team ${team} --stack ${stack}.`,
        );
      }
    }
  }
  return problems;
}

function legacyLayoutProblems(root: string): string[] {
  const problems: string[] = [];
  for (const legacy of [
    { dir: "apis", dest: "api" },
    { dir: "screens", dest: "web" },
  ] as const) {
    const base = join(root, legacy.dir);
    if (!existsSync(base) || !statSync(base).isDirectory()) continue;
    const names = readdirSync(base).filter((name) => !name.startsWith("."));
    if (names.length === 0) {
      problems.push(`Fix: ${legacy.dir}/ is the old layout. Move each team to apps/<team>/${legacy.dest}.`);
      continue;
    }
    for (const name of names.sort()) {
      problems.push(`Fix: ${legacy.dir}/${name} is the old layout. Move it to apps/${name}/${legacy.dest}.`);
    }
  }
  return problems;
}
