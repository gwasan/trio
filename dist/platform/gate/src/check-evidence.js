import { readdirSync, readFileSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, relative } from "node:path";
import { isDirectRun } from "./is-main.js";
import { repoRoot } from "./repo-root.js";
const sourceFile = /(?:^|\/)(?:apis|screens)\/([a-z0-9-]+)\/src\//;
const testFile = /(?:^|\/)(?:apis|screens)\/([a-z0-9-]+)\/tests\/.+\.(?:test|spec)\.ts$/;
function normalise(file) {
    return file.replaceAll("\\", "/").replace(/^\.\//, "");
}
export function missingTeamTestProblems(files) {
    const sources = new Map();
    const tested = new Set();
    for (const file of files) {
        const path = normalise(file);
        const source = sourceFile.exec(path);
        const team = source?.[1];
        if (team !== undefined) {
            const list = sources.get(team) ?? [];
            list.push(path);
            sources.set(team, list);
        }
        const test = testFile.exec(path);
        const testedTeam = test?.[1];
        if (testedTeam !== undefined)
            tested.add(testedTeam);
    }
    const problems = [];
    for (const team of [...sources.keys()].sort()) {
        if (tested.has(team))
            continue;
        const paths = sources.get(team) ?? [];
        problems.push(`Fix: ${paths.join(", ")} changes ${team} source and this change does not add or change a test for ${team}. Add or change a file under apis/${team}/tests/ or screens/${team}/tests/ whose name ends in .test.ts or .spec.ts.`);
    }
    return problems;
}
function workItemId(text) {
    return /^identifier:\s*["']?([A-Za-z0-9-]+)["']?\s*$/m.exec(text)?.[1];
}
// Work item specs are specs/<team>/<identifier>.md. specs/platform/model holds the
// TLA+ machine from the work-item check. It is not a team spec, so a note there
// does not count as a second copy of a work item id.
const specFile = /(?:^|\/)specs\/(?!platform\/)[a-z][a-z0-9-]{0,31}\/.+\.md$/;
function specFiles(dir, root, files) {
    let names;
    try {
        names = readdirSync(dir);
    }
    catch {
        return;
    }
    for (const name of names) {
        if (name === "node_modules" || name === ".git" || name === "dist")
            continue;
        const path = join(dir, name);
        const rel = relative(root, path).replaceAll("\\", "/");
        if (rel === "platform/gate/fixtures" || rel.startsWith("platform/gate/fixtures/"))
            continue;
        if (statSync(path).isDirectory()) {
            specFiles(path, root, files);
            continue;
        }
        if (specFile.test(rel))
            files.push(path);
    }
}
export function duplicateSpecProblems(root) {
    const byId = new Map();
    const files = [];
    specFiles(root, root, files);
    for (const file of files) {
        const id = workItemId(readFileSync(file, "utf8"));
        if (id === undefined)
            continue;
        const display = relative(root, file).replaceAll("\\", "/");
        const list = byId.get(id) ?? [];
        list.push(display);
        byId.set(id, list);
    }
    const problems = [];
    for (const [id, files] of [...byId.entries()].sort(([left], [right]) => left.localeCompare(right))) {
        if (files.length < 2)
            continue;
        problems.push(`Fix: work item ${id} has more than one spec: ${files.sort().join(", ")}. Write the spec to specs/<team>/${id}.md and remove the other file.`);
    }
    return problems;
}
function git(root, args) {
    const result = spawnSync("git", [...args], { cwd: root, encoding: "utf8" });
    if (result.status !== 0) {
        throw new Error(`Fix: git ${args.join(" ")} failed. The evidence check fails closed.\n${result.stderr}`);
    }
    return result.stdout;
}
function changedFiles(root, env) {
    const head = env.HEAD_SHA && env.HEAD_SHA !== "" ? env.HEAD_SHA : "HEAD";
    let base = env.BASE_SHA && env.BASE_SHA !== "" ? env.BASE_SHA : "";
    if (base === "") {
        for (const candidate of ["origin/main", "main"]) {
            const found = spawnSync("git", ["rev-parse", "--verify", candidate], { cwd: root, encoding: "utf8" });
            if (found.status === 0) {
                base = candidate;
                break;
            }
        }
    }
    if (base === "")
        throw new Error("Fix: no main ref. The evidence check fails closed.");
    return git(root, ["diff", "--name-only", `${base}...${head}`])
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line !== "");
}
export function evidenceProblems(root, env = process.env) {
    return [...duplicateSpecProblems(root), ...missingTeamTestProblems(changedFiles(root, env))];
}
if (isDirectRun(import.meta.url)) {
    try {
        const problems = evidenceProblems(repoRoot(import.meta.url));
        if (problems.length === 0) {
            console.log("evidence: ok");
        }
        else {
            for (const problem of problems)
                console.error(problem);
            process.exit(1);
        }
    }
    catch (error) {
        const message = error instanceof Error ? error.message : "evidence check failed";
        console.error(message);
        process.exit(1);
    }
}
