import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync, globSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parse, stringify } from "yaml";
import { overlayProblems, secretProblems, validateSchema } from "../../../platform/gate/src/check-config.js";
import { checkOwnership } from "../../../platform/gate/src/check-ownership.js";
import { checkStrict } from "../../../platform/gate/src/check-strict.js";
import { isDirectRun } from "../../../platform/gate/src/is-main.js";
import { runNodeTests } from "../../../platform/gate/src/run-tests.js";
import { runScopeCheck } from "../../../platform/gate/src/check-scope-cli.js";
import { repoRoot } from "../../../platform/gate/src/repo-root.js";
import { approvedTeams } from "../../../platform/gate/src/teams.js";
import { portalLinkProblems } from "../../../platform/portal/src/links.js";
import { parseSemver } from "./semver.js";
import { trioRootFrom, trioVersion } from "./version.js";
const require = createRequire(import.meta.url);
const allowedKeys = new Set(["trio", "extends", "identities", "secrets"]);
function readYaml(file) {
    const document = parse(readFileSync(file, "utf8"));
    if (typeof document !== "object" || document === null || Array.isArray(document)) {
        throw new Error(`Fix: ${file} must be a mapping.`);
    }
    return document;
}
function packageBin(name, binName) {
    const paths = require.resolve.paths(name) ?? [];
    for (const entry of paths) {
        const pkgPath = join(entry, name, "package.json");
        if (!existsSync(pkgPath))
            continue;
        const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
        const relative = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.[binName];
        if (relative === undefined)
            continue;
        return join(dirname(pkgPath), relative);
    }
    throw new Error(`Fix: ${name} does not expose ${binName}.`);
}
function run(command, args, cwd, env = process.env) {
    const result = spawnSync(command, args, { cwd, stdio: "inherit", env });
    return result.status ?? 1;
}
function schemaBinary(appRoot, trioRoot) {
    const fromEnv = process.env.TRIO_JSONSCHEMA_BIN;
    if (fromEnv !== undefined && fromEnv !== "" && existsSync(fromEnv))
        return fromEnv;
    for (const root of [trioRoot, appRoot]) {
        const bin = join(root, ".venv/bin/check-jsonschema");
        if (existsSync(bin))
            return bin;
    }
    const venv = join(appRoot, ".venv");
    const requirements = join(trioRoot, "platform/gate/requirements.txt");
    const created = spawnSync("python3", ["-m", "venv", venv], { cwd: appRoot, stdio: "inherit" });
    if (created.status !== 0) {
        throw new Error("Fix: install Python 3 so the gate can create .venv and install check-jsonschema.");
    }
    const pip = spawnSync(join(venv, "bin/pip"), ["install", "-r", requirements], { cwd: appRoot, stdio: "inherit" });
    if (pip.status !== 0) {
        throw new Error("Fix: pip install of check-jsonschema failed. The requirements file ships with trio.");
    }
    return join(venv, "bin/check-jsonschema");
}
export function appOverlayProblems(trioRoot, appRoot) {
    return mergedConfig(trioRoot, appRoot).problems;
}
function mergedConfig(trioRoot, appRoot) {
    const defaults = readYaml(join(trioRoot, "config/base.yaml"));
    const overlay = readYaml(join(appRoot, "trio.config.yaml"));
    const problems = [];
    if (overlay.extends !== "trio/defaults") {
        problems.push("Fix: trio.config.yaml extends must be trio/defaults.");
    }
    if (typeof overlay.trio !== "string" || parseSemver(overlay.trio) === undefined) {
        problems.push("Fix: trio.config.yaml trio must be a semver pin X.Y.Z.");
    }
    for (const key of Object.keys(overlay)) {
        if (!allowedKeys.has(key)) {
            problems.push(`Fix: remove ${key} from trio.config.yaml. An app cannot change approvals, the state machine, checks, or the model ladder.`);
        }
    }
    if ("secrets" in overlay) {
        const secrets = overlay.secrets;
        if (typeof secrets !== "object" || secrets === null || Array.isArray(secrets)) {
            problems.push("Fix: secrets in trio.config.yaml must be a mapping.");
        }
        else {
            for (const key of Object.keys(secrets)) {
                if (key !== "team_passwords")
                    problems.push(`Fix: remove secrets.${key} from trio.config.yaml.`);
            }
        }
    }
    if (problems.length > 0)
        return { problems };
    const merged = { ...defaults };
    if ("identities" in overlay)
        merged.identities = overlay.identities;
    const baseSecrets = defaults.secrets;
    const basePasswords = typeof baseSecrets === "object" && baseSecrets !== null && !Array.isArray(baseSecrets) &&
        "team_passwords" in baseSecrets && typeof baseSecrets.team_passwords === "object" && baseSecrets.team_passwords !== null
        ? { ...baseSecrets.team_passwords }
        : {};
    const extraSecrets = overlay.secrets;
    const extraPasswords = typeof extraSecrets === "object" && extraSecrets !== null && !Array.isArray(extraSecrets) &&
        "team_passwords" in extraSecrets && typeof extraSecrets.team_passwords === "object" && extraSecrets.team_passwords !== null
        ? extraSecrets.team_passwords
        : {};
    merged.secrets = { team_passwords: { ...basePasswords, ...extraPasswords } };
    return { problems, document: merged };
}
function configGate(trioRoot, appRoot) {
    const problems = [];
    if (existsSync(join(appRoot, "config/base.yaml"))) {
        problems.push("Fix: remove config/base.yaml. trio.config.yaml extends trio defaults and cannot replace them.");
    }
    if (existsSync(join(appRoot, "config/transitions.yaml"))) {
        problems.push("Fix: remove config/transitions.yaml. The state machine stays in trio.");
    }
    const merged = mergedConfig(trioRoot, appRoot);
    problems.push(...merged.problems);
    if (merged.document === undefined) {
        for (const problem of problems)
            console.error(problem);
        return 1;
    }
    const teams = approvedTeams(appRoot);
    const passwords = merged.document.secrets.team_passwords;
    for (const team of teams) {
        const expected = `secret://team-${team}-password`;
        if (passwords[team] !== expected) {
            problems.push(`Fix: set secrets.team_passwords.${team} to ${expected} in trio.config.yaml. Do not commit the password.`);
        }
    }
    for (const name of Object.keys(passwords)) {
        if (!teams.includes(name)) {
            problems.push(`Fix: secrets.team_passwords.${name} has no team. Remove it or run trio add team ${name}.`);
        }
    }
    const dir = mkdtempSync(join(tmpdir(), "trio-config-"));
    try {
        const mergedFile = join(dir, "base.yaml");
        writeFileSync(mergedFile, stringify(merged.document));
        const bin = schemaBinary(appRoot, trioRoot);
        const base = validateSchema(bin, join(trioRoot, "config/schema/base.schema.json"), mergedFile);
        if (!base.ok)
            problems.push(base.message);
        problems.push(...secretProblems(mergedFile));
        for (const team of teams) {
            const teamFile = join(appRoot, "config/teams", team, "team.yaml");
            const routinesFile = join(appRoot, "config/teams", team, "routines.yaml");
            const teamResult = validateSchema(bin, join(trioRoot, "config/schema/team.schema.json"), teamFile);
            if (!teamResult.ok)
                problems.push(teamResult.message);
            const routinesResult = validateSchema(bin, join(trioRoot, "config/schema/routines.schema.json"), routinesFile);
            if (!routinesResult.ok)
                problems.push(routinesResult.message);
            problems.push(...secretProblems(teamFile), ...overlayProblems(teamFile), ...secretProblems(routinesFile));
        }
        for (const relative of ["deploy/helm/values.yaml", "deploy/compose.yaml", "trio.config.yaml", "config/portal.yaml"]) {
            const file = join(appRoot, relative);
            if (existsSync(file))
                problems.push(...secretProblems(file));
        }
    }
    finally {
        rmSync(dir, { recursive: true, force: true });
    }
    if (problems.length > 0) {
        for (const problem of problems)
            console.error(problem);
        return 1;
    }
    console.log("config: ok");
    return 0;
}
function workflowProblems(appRoot) {
    const config = readYaml(join(appRoot, "trio.config.yaml"));
    const version = typeof config.trio === "string" ? config.trio : "";
    const file = join(appRoot, ".github/workflows/gate.yml");
    if (!existsSync(file)) {
        return ["Fix: .github/workflows/gate.yml must call the trio reusable gate workflow."];
    }
    const text = readFileSync(file, "utf8");
    const pin = `gwasan/trio/.github/workflows/gate-reusable.yml@v${version}`;
    if (!text.includes(`uses: ${pin}`)) {
        return [`Fix: .github/workflows/gate.yml must use ${pin}. An app cannot replace or weaken the gate.`];
    }
    return [];
}
function checkApp(appRoot) {
    const trioRoot = trioRootFrom(import.meta.url);
    const strict = checkStrict(appRoot);
    if (strict.length > 0) {
        for (const problem of strict)
            console.error(problem.message);
        return 1;
    }
    console.log("strict: ok");
    const tsc = packageBin("typescript", "tsc");
    const projects = [
        join(appRoot, "tsconfig.json"),
        ...approvedTeams(appRoot).flatMap((team) => [
            join(appRoot, "apis", team, "tsconfig.json"),
            join(appRoot, "screens", team, "tsconfig.json"),
        ]),
    ];
    for (const project of projects) {
        console.log(`typecheck ${project.slice(appRoot.length + 1)}`);
        const status = run(process.execPath, [tsc, "--noEmit", "-p", project], appRoot);
        if (status !== 0)
            return status;
    }
    console.log("typecheck: every project passed");
    const areas = ["apis", "screens"].filter((area) => existsSync(join(appRoot, area)));
    if (areas.length > 0) {
        const depcruise = packageBin("dependency-cruiser", "depcruise");
        const status = run(process.execPath, [depcruise, "--config", join(trioRoot, "platform/lint/dependency-cruiser.cjs"), "--output-type", "err-long", ...areas], appRoot, { ...process.env, TRIO_CHECK_ROOT: appRoot });
        if (status !== 0)
            return status;
    }
    const files = globSync(["apis/*/tests/*.test.ts", "screens/*/tests/*.test.ts"], { cwd: appRoot }).map((file) => join(appRoot, file));
    if (files.length === 0) {
        if (approvedTeams(appRoot).length > 0) {
            console.error("Fix: the test runner found no test files.");
            return 1;
        }
        console.log("tests 0");
    }
    else {
        const result = runNodeTests(files);
        process.stdout.write(result.output);
        if (result.status !== 0)
            return result.status;
    }
    if (configGate(trioRoot, appRoot) !== 0)
        return 1;
    const ownership = checkOwnership(appRoot);
    if (ownership.length > 0) {
        for (const problem of ownership)
            console.error(problem);
        return 1;
    }
    console.log("ownership: ok");
    const links = portalLinkProblems(appRoot);
    if (links.length > 0) {
        for (const problem of links)
            console.error(problem);
        return 1;
    }
    console.log("portal: ok");
    const workflow = workflowProblems(appRoot);
    if (workflow.length > 0) {
        for (const problem of workflow)
            console.error(problem);
        return 1;
    }
    console.log("workflow: ok");
    const specs = globSync(["screens/*/tests/*.spec.ts"], { cwd: appRoot });
    if (specs.length === 0) {
        console.log("playwright: no screen specs");
    }
    else if (!existsSync(join(appRoot, "playwright.config.ts"))) {
        console.error("Fix: add playwright.config.ts. Screen specs must run under the gate reporter with retries 0.");
        return 1;
    }
    else {
        const playwright = packageBin("@playwright/test", "playwright");
        const status = run(process.execPath, [playwright, "test"], appRoot);
        if (status !== 0)
            return status;
    }
    if (process.env.PR_NUMBER !== undefined && process.env.PR_NUMBER !== "") {
        const scope = runScopeCheck(appRoot, process.env);
        if (scope.length > 0) {
            for (const problem of scope)
                console.error(problem);
            return 1;
        }
        console.log("scope: ok");
    }
    console.log("check: ok");
    return 0;
}
function distDrift(root) {
    const build = spawnSync(process.execPath, ["scripts/build-dist.js"], { cwd: root, stdio: "inherit" });
    if ((build.status ?? 1) !== 0)
        return build.status ?? 1;
    const status = spawnSync("git", ["status", "--porcelain", "--", "dist"], { cwd: root, encoding: "utf8" });
    if ((status.status ?? 1) !== 0)
        return status.status ?? 1;
    if (status.stdout.trim() !== "") {
        console.error("Fix: dist does not match the TypeScript sources. Run node scripts/build-dist.js and commit dist.");
        console.error(status.stdout);
        return 1;
    }
    return 0;
}
function checkFramework(root) {
    if (distDrift(root) !== 0)
        return 1;
    const steps = [
        ["pnpm", ["lint"]],
        ["node", ["--experimental-strip-types", "platform/gate/src/check-dynamic.ts"]],
        ["pnpm", ["typecheck"]],
        ["pnpm", ["boundaries"]],
        ["pnpm", ["test"]],
        ["pnpm", ["config:check"]],
        ["pnpm", ["ownership"]],
        ["pnpm", ["evidence"]],
        ["pnpm", ["test:timers"]],
        ["pnpm", ["test:spike"]],
        ["pnpm", ["test:smoke"]],
        ["node", ["--experimental-strip-types", "platform/gate/src/check-work-item.ts", "--tlc"]],
    ];
    for (const [command, args] of steps) {
        const status = run(command, args, root);
        if (status !== 0)
            return status;
    }
    if (process.env.PR_NUMBER !== undefined && process.env.PR_NUMBER !== "") {
        const status = run("pnpm", ["gate:scope"], root);
        if (status !== 0)
            return status;
    }
    return 0;
}
export function check(dir) {
    if (existsSync(join(dir, "trio.config.yaml")) && !existsSync(join(dir, "platform/gate/src/teams.ts"))) {
        return checkApp(dir);
    }
    if (existsSync(join(dir, "platform/gate/src/teams.ts")))
        return checkFramework(dir);
    console.error("Fix: run trio check in an app created by create-trio, or in the trio repository.");
    return 1;
}
export function printVersion() {
    console.log(trioVersion(trioRootFrom(import.meta.url)));
}
if (isDirectRun(import.meta.url)) {
    process.exit(check(repoRoot(import.meta.url)));
}
