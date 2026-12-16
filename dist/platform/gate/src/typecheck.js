import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { isDirectRun } from "./is-main.js";
import { repoRoot } from "./repo-root.js";
import { approvedTeams } from "./teams.js";
function configsIn(dir) {
    if (!existsSync(dir))
        return [];
    return readdirSync(dir)
        .filter((name) => existsSync(join(dir, name, "tsconfig.json")))
        .map((name) => join(dir, name, "tsconfig.json"));
}
export function typecheckProjects(root) {
    const projects = [
        join(root, "tsconfig.json"),
        join(root, "platform/agent-runtime/tsconfig.json"),
        join(root, "platform/gate/tsconfig.json"),
        join(root, "platform/portal/tsconfig.json"),
        join(root, "packages/cli/tsconfig.json"),
        ...approvedTeams(root).flatMap((team) => [
            join(root, "apis", team, "tsconfig.json"),
            join(root, "screens", team, "tsconfig.json"),
        ]),
        ...configsIn(join(root, "template/fixtures/demo/apis")),
        ...configsIn(join(root, "template/fixtures/demo/screens")),
    ];
    for (const project of projects) {
        console.log(`typecheck ${project.slice(root.length + 1)}`);
        const result = spawnSync("pnpm", ["exec", "tsc", "--noEmit", "-p", project], {
            cwd: root,
            stdio: "inherit",
        });
        if (result.status !== 0)
            return result.status ?? 1;
    }
    return 0;
}
if (isDirectRun(import.meta.url)) {
    process.exit(typecheckProjects(repoRoot(import.meta.url)));
}
