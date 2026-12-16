import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
export function repoRoot(start) {
    let dir = start.startsWith("file:") ? dirname(fileURLToPath(start)) : start;
    for (let hop = 0; hop < 16; hop += 1) {
        if (existsSync(join(dir, "pnpm-workspace.yaml")))
            return dir;
        const parent = dirname(dir);
        if (parent === dir)
            break;
        dir = parent;
    }
    throw new Error("Fix: run this command from the trio repository. pnpm-workspace.yaml was not found.");
}
