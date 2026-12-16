import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { isDirectRun } from "./is-main.js";
import { repoRoot } from "./repo-root.js";
import { dataExtensions, teamSourceFindings } from "./team-source.js";
const areas = ["apis", "screens", "config/teams"];
function readAllowedImports(start) {
    let dir = start;
    for (let hop = 0; hop < 8; hop += 1) {
        const path = join(dir, "config/allowed-imports.txt");
        if (existsSync(path)) {
            return readFileSync(path, "utf8")
                .split("\n")
                .map((line) => line.trim())
                .filter((line) => line !== "" && !line.startsWith("#"));
        }
        const parent = dirname(dir);
        if (parent === dir)
            break;
        dir = parent;
    }
    return [];
}
function walk(dir, root, files) {
    if (!existsSync(dir))
        return;
    for (const name of readdirSync(dir)) {
        if (name === "node_modules")
            continue;
        const path = join(dir, name);
        const rel = relative(root, path);
        if (rel === "platform/gate/fixtures" || rel.startsWith("platform/gate/fixtures/"))
            continue;
        if (statSync(path).isDirectory()) {
            walk(path, root, files);
            continue;
        }
        if (dataExtensions.has(extnameOf(name)))
            continue;
        files.push(path);
    }
}
function extnameOf(name) {
    const dot = name.lastIndexOf(".");
    if (dot <= 0)
        return "";
    return name.slice(dot);
}
function fix(display, name) {
    return `Fix: ${display} uses ${name}. That can load another team's internal file without a static import. This ban applies to team folders only (apis/, screens/, and config/teams/), not platform/. Use the public entry point (apis/<team>/src/index.ts or screens/<team>/src/index.ts).`;
}
export function dynamicBypassProblems(root) {
    const files = [];
    for (const area of areas)
        walk(join(root, area), root, files);
    const allowed = readAllowedImports(root);
    const problems = [];
    for (const file of files) {
        const display = relative(root, file).replaceAll("\\", "/");
        for (const name of teamSourceFindings(readFileSync(file, "utf8"), display, allowed)) {
            problems.push(fix(display, name));
        }
    }
    return problems;
}
if (isDirectRun(import.meta.url)) {
    const problems = dynamicBypassProblems(repoRoot(import.meta.url));
    if (problems.length === 0) {
        console.log("dynamic: ok");
    }
    else {
        for (const problem of problems)
            console.error(problem);
        process.exit(1);
    }
}
