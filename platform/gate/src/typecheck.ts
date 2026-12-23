import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { isDirectRun } from "./is-main.ts";
import { repoRoot } from "./repo-root.ts";
import { approvedTeams } from "./teams.ts";

function packageConfigs(root: string): string[] {
  const apps = join(root, "apps");
  if (!existsSync(apps)) return [];
  const projects: string[] = [];
  for (const team of readdirSync(apps)) {
    for (const area of ["api", "web"]) {
      const file = join(apps, team, area, "tsconfig.json");
      if (existsSync(file)) projects.push(file);
    }
  }
  return projects;
}

export function typecheckProjects(root: string): number {
  const projects = [
    join(root, "tsconfig.json"),
    join(root, "platform/agent-runtime/tsconfig.json"),
    join(root, "platform/gate/tsconfig.json"),
    join(root, "platform/portal/tsconfig.json"),
    join(root, "platform/graphical-answers/tsconfig.json"),
    join(root, "platform/model-provider/tsconfig.json"),
    join(root, "platform/team-store/tsconfig.json"),
    join(root, "platform/workspace/tsconfig.json"),
    join(root, "packages/cli/tsconfig.json"),
    ...approvedTeams(root).flatMap((team) => [
      join(root, "apps", team, "api", "tsconfig.json"),
      join(root, "apps", team, "web", "tsconfig.json"),
    ]),
    ...packageConfigs(join(root, "template/fixtures/demo")),
  ];
  for (const project of projects) {
    console.log(`typecheck ${project.slice(root.length + 1)}`);
    const result = spawnSync("pnpm", ["exec", "tsc", "--noEmit", "-p", project], {
      cwd: root,
      stdio: "inherit",
    });
    if (result.status !== 0) return result.status ?? 1;
  }
  return 0;
}

if (isDirectRun(import.meta.url)) {
  process.exit(typecheckProjects(repoRoot(import.meta.url)));
}
