import { spawnSync } from "node:child_process";
import { join } from "node:path";

import { isDirectRun } from "./is-main.ts";
import { repoRoot } from "./repo-root.ts";
import { REQUIRED_TEAMS } from "./teams.ts";

export function typecheckProjects(root: string): number {
  const projects = [
    join(root, "tsconfig.json"),
    join(root, "platform/agent-runtime/tsconfig.json"),
    join(root, "platform/gate/tsconfig.json"),
    join(root, "platform/portal/tsconfig.json"),
    ...REQUIRED_TEAMS.flatMap((team) => [
      join(root, "apis", team, "tsconfig.json"),
      join(root, "screens", team, "tsconfig.json"),
    ]),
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
