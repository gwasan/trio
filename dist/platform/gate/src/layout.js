import { existsSync } from "node:fs";
import { join } from "node:path";
import { approvedTeams } from "./teams.js";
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
export function layoutProblems(root) {
    const problems = [];
    for (const team of approvedTeams(root)) {
        for (const pattern of required) {
            const relative = pattern.replaceAll("{team}", team);
            if (!existsSync(join(root, relative))) {
                problems.push(`Fix: ${relative} is missing. Run trio add team ${team}.`);
            }
        }
    }
    return problems;
}
