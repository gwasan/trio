import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDirectRun } from "./is-main.js";
import { repoRoot } from "./repo-root.js";
const allowedChildOptions = new Set(["rootDir", "outDir", "types", "lib", "noEmit"]);
function sameFile(left, right) {
    try {
        return realpathSync(left) === realpathSync(right);
    }
    catch {
        return false;
    }
}
function extendsBase(root, file, extendsPath) {
    let resolved;
    try {
        resolved = realpathSync(resolve(dirname(file), extendsPath));
    }
    catch {
        return false;
    }
    const candidates = [
        join(root, "platform/tsconfig/base.json"),
        join(root, "node_modules/trio/platform/tsconfig/base.json"),
        join(dirname(fileURLToPath(import.meta.url)), "../../tsconfig/base.json"),
    ];
    return candidates.some((candidate) => sameFile(candidate, resolved));
}
function walk(dir, found) {
    if (!existsSync(dir))
        return;
    for (const name of readdirSync(dir)) {
        if (name === "node_modules" || name === "fixtures" || name === "dist")
            continue;
        const path = join(dir, name);
        const stat = statSync(path);
        if (stat.isDirectory()) {
            walk(path, found);
            continue;
        }
        if (name === "tsconfig.json")
            found.push(path);
    }
}
function readJson(path) {
    return JSON.parse(readFileSync(path, "utf8"));
}
export function inspectTsconfig(root, file) {
    const problems = [];
    const display = relative(root, file);
    let parsed;
    try {
        parsed = readJson(file);
    }
    catch (error) {
        const detail = error instanceof Error ? error.message : "unreadable";
        return [
            {
                file: display,
                message: `Fix: ${display} is not JSON (${detail}). Team tsconfig files extend platform/tsconfig/base.json and contain no comments.`,
            },
        ];
    }
    const extendsPath = parsed.extends;
    if (typeof extendsPath !== "string" || !extendsBase(root, file, extendsPath)) {
        problems.push({
            file: display,
            message: `Fix: ${display} must extend platform/tsconfig/base.json. A team cannot supply its own strict settings.`,
        });
    }
    const options = parsed.compilerOptions ?? {};
    for (const key of Object.keys(options)) {
        if (!allowedChildOptions.has(key)) {
            problems.push({
                file: display,
                message: `Fix: delete compilerOptions.${key} from ${display}. Strict settings, including strict and noUncheckedIndexedAccess, come from platform/tsconfig/base.json and a team cannot restate or turn them off.`,
            });
        }
    }
    if (options.noEmit === false) {
        problems.push({
            file: display,
            message: `Fix: do not set noEmit to false in ${display}.`,
        });
    }
    return problems;
}
export function checkStrict(root) {
    const problems = [];
    const configs = [];
    for (const dir of ["apis", "screens", "platform", "packages", "migrations"]) {
        walk(join(root, dir), configs);
    }
    walk(join(root, "template/fixtures/demo/apis"), configs);
    walk(join(root, "template/fixtures/demo/screens"), configs);
    configs.push(join(root, "tsconfig.json"));
    const base = join(root, "platform/tsconfig/base.json");
    for (const file of configs) {
        if (file === base)
            continue;
        if (!existsSync(file))
            continue;
        problems.push(...inspectTsconfig(root, file));
    }
    for (const dir of [
        "apis",
        "screens",
        "packages",
        "migrations",
        "template/fixtures/demo/apis",
        "template/fixtures/demo/screens",
    ]) {
        scanSuppressions(join(root, dir), root, problems);
    }
    return problems;
}
export function suppressionProblems(dir) {
    const problems = [];
    if (existsSync(dir))
        scanSuppressions(dir, dir, problems);
    return problems;
}
function scanSuppressions(dir, root, problems) {
    if (!existsSync(dir))
        return;
    for (const name of readdirSync(dir)) {
        if (name === "node_modules" || name === "fixtures")
            continue;
        const path = join(dir, name);
        const stat = statSync(path);
        if (stat.isDirectory()) {
            scanSuppressions(path, root, problems);
            continue;
        }
        if (!name.endsWith(".ts") && !name.endsWith(".tsx"))
            continue;
        const text = readFileSync(path, "utf8");
        if (!/@ts-(?:nocheck|ignore|expect-error)\b/.test(text))
            continue;
        problems.push({
            file: relative(root, path),
            message: `Fix: remove the TypeScript suppression in ${relative(root, path)}. Strict checking is owned by platform/tsconfig/base.json.`,
        });
    }
}
if (isDirectRun(import.meta.url)) {
    const problems = checkStrict(repoRoot(import.meta.url));
    if (problems.length === 0) {
        console.log("strict: ok");
    }
    else {
        for (const problem of problems)
            console.error(problem.message);
        process.exit(1);
    }
}
