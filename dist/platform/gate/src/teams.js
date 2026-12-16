import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
export const TEAM_NAME = /^[a-z][a-z0-9-]{0,31}$/;
export const REQUIRED_TEAMS = ["payments", "orders", "catalog", "accounts", "support"];
export const TEAM_AREAS = ["apis", "screens", "specs", "config/teams"];
export const PLATFORM_PREFIXES = [
    "platform/",
    "deploy/",
    "config/schema/",
    "specs/platform/",
    ".github/",
    "packages/",
    "template/",
    "migrations/",
];
export const PLATFORM_FILES = [
    "config/base.yaml",
    "config/transitions.yaml",
    "CODEOWNERS",
    "Makefile",
    "package.json",
    "pnpm-workspace.yaml",
    "pnpm-lock.yaml",
    "tsconfig.json",
    "playwright.config.ts",
    "README.md",
    "LICENSE",
    ".gitignore",
    ".npmrc",
    ".dockerignore",
    "trio.config.yaml",
];
const RESERVED_DIRS = new Set(["platform"]);
export function approvedTeams(root) {
    const dir = join(root, "config/teams");
    if (!existsSync(dir))
        return [];
    const names = [];
    for (const name of readdirSync(dir)) {
        if (!TEAM_NAME.test(name) || RESERVED_DIRS.has(name))
            continue;
        const teamDir = join(dir, name);
        if (!statSync(teamDir).isDirectory())
            continue;
        if (!existsSync(join(teamDir, "team.yaml")))
            continue;
        names.push(name);
    }
    names.sort();
    return names;
}
export function discoverTeamDirs(root) {
    const found = new Set();
    for (const area of TEAM_AREAS) {
        const dir = join(root, area);
        if (!existsSync(dir))
            continue;
        for (const name of readdirSync(dir)) {
            if (name.startsWith(".") || RESERVED_DIRS.has(name))
                continue;
            if (statSync(join(dir, name)).isDirectory())
                found.add(name);
        }
    }
    return [...found].sort();
}
export function unexpectedTeamRootProblems(root) {
    const problems = [];
    for (const area of TEAM_AREAS) {
        const dir = join(root, area);
        if (!existsSync(dir))
            continue;
        for (const name of readdirSync(dir)) {
            const allowedPlatform = area === "specs" && name === "platform";
            const hidden = name.startsWith(".");
            const platformNamed = name === "platform" && !allowedPlatform;
            if (!hidden && !platformNamed)
                continue;
            if (!statSync(join(dir, name)).isDirectory())
                continue;
            problems.push(`Fix: remove ${area}/${name}. The scope check rejects a folder named platform or a folder whose name starts with a dot under a team root. specs/platform is the only exception.`);
        }
    }
    return problems;
}
export function assertApprovedTeams(found, approved) {
    const problems = [];
    const missing = approved.filter((team) => !found.includes(team));
    const extra = found.filter((team) => !approved.includes(team));
    if (missing.length > 0) {
        problems.push(`Fix: these approved teams have no config/teams overlay: ${missing.join(", ")}. Run trio add team for each name.`);
    }
    if (extra.length > 0) {
        problems.push(`Fix: ${extra.join(", ")} is not an approved team. Run trio add team so the folder has team.yaml, the layout, a secret:// password reference, and CODEOWNERS lines.`);
    }
    return problems;
}
