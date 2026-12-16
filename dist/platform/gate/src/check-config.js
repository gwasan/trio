import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { defaultRetryLimit, mermaidEdges, moveRules, retryLimitMax, retryLimitMin, stateFromMermaidName, states, } from "../../agent-runtime/src/index.js";
import { findSecretValues } from "./identities.js";
import { isDirectRun } from "./is-main.js";
import { repoRoot } from "./repo-root.js";
import { approvedTeams } from "./teams.js";
const overlayKeys = new Set(["team", "extra_checks", "tools", "model_ladders"]);
const defaultLadder = [
    "openai.gpt-oss-20b-1:0",
    "qwen.qwen3-coder-30b-a3b-v1:0",
    "openai.gpt-oss-120b-1:0",
];
export function checkJsonschemaBin(root) {
    const local = join(root, ".venv/bin/check-jsonschema");
    if (existsSync(local))
        return local;
    const found = spawnSync("bash", ["-lc", "command -v check-jsonschema"], { encoding: "utf8" });
    const path = found.stdout.trim();
    if (found.status === 0 && path !== "")
        return path;
    const venv = spawnSync("python3", ["-m", "venv", join(root, ".venv")], { cwd: root, stdio: "inherit" });
    if (venv.status !== 0) {
        throw new Error("Fix: install Python 3 so the gate can create .venv and install check-jsonschema.");
    }
    const pip = spawnSync(join(root, ".venv/bin/pip"), ["install", "-r", join(root, "platform/gate/requirements.txt")], { cwd: root, stdio: "inherit" });
    if (pip.status !== 0) {
        throw new Error("Fix: pip install -r platform/gate/requirements.txt failed. check-jsonschema is required.");
    }
    return local;
}
export function validateSchema(bin, schema, file) {
    const result = spawnSync(bin, ["--schemafile", schema, file], { encoding: "utf8" });
    if (result.status === 0)
        return { ok: true, message: "" };
    const detail = `${result.stdout}${result.stderr}`.trim();
    return {
        ok: false,
        message: `${detail}\nFix: ${file} does not match its schema. Remove unknown keys, keep secrets as secret:// references, and do not let a team overlay change approvals, the state machine, or platform checks.`,
    };
}
export function secretProblems(file) {
    const problems = [];
    const document = parse(readFileSync(file, "utf8"));
    findSecretValues(document, file, problems);
    return problems;
}
export function overlayProblems(file) {
    const document = parse(readFileSync(file, "utf8"));
    if (typeof document !== "object" || document === null || Array.isArray(document)) {
        return [`Fix: ${file} must be a mapping. A team overlay may only set team, model_ladders, extra_checks, and tools.`];
    }
    const problems = [];
    for (const key of Object.keys(document)) {
        if (!overlayKeys.has(key)) {
            problems.push(`Fix: remove ${key} from ${file}. A team overlay may only set team, model_ladders, extra_checks, and tools. It cannot change approval rules, the state machine, or platform checks.`);
        }
    }
    if ("model_ladders" in document && typeof document.model_ladders === "object" && document.model_ladders !== null) {
        for (const [agent, ladder] of Object.entries(document.model_ladders)) {
            const names = ladderNames(ladder);
            if (names === null || names.join("|") !== defaultLadder.join("|")) {
                problems.push(`Fix: ${file} model_ladders.${agent} must stay in the default order (${defaultLadder.join(", ")}). An overlay may not reorder the ladder.`);
            }
        }
    }
    return problems;
}
function ladderNames(ladder) {
    if (!Array.isArray(ladder))
        return null;
    const names = [];
    for (const step of ladder) {
        if (typeof step !== "object" || step === null || !("name" in step) || typeof step.name !== "string")
            return null;
        names.push(step.name);
    }
    return names;
}
function pairKey(from, to, when) {
    return `${from}|${to}|${when}`;
}
export function transitionDrift(root) {
    const problems = [];
    const yamlPath = join(root, "config/transitions.yaml");
    const document = parse(readFileSync(yamlPath, "utf8"));
    if (typeof document !== "object" || document === null || !("transitions" in document)) {
        return ["Fix: config/transitions.yaml must list the same 24 moves as platform/agent-runtime/src/state-machine.ts."];
    }
    const retryLimit = "retry_limit" in document ? document.retry_limit : undefined;
    if (retryLimit !== defaultRetryLimit) {
        problems.push(`Fix: config/transitions.yaml retry_limit is ${String(retryLimit)} and the code default is ${defaultRetryLimit}. Make them equal.`);
    }
    const listed = document.transitions;
    if (!Array.isArray(listed)) {
        return ["Fix: config/transitions.yaml transitions must be a list."];
    }
    const fromYaml = new Set();
    for (const entry of listed) {
        if (typeof entry !== "object" || entry === null)
            continue;
        const from = "from" in entry ? String(entry.from) : "";
        const to = "to" in entry ? String(entry.to) : "";
        const when = "when" in entry ? String(entry.when) : "";
        fromYaml.add(pairKey(from, to, when));
    }
    const fromCode = new Set(moveRules.map((rule) => pairKey(rule.from, rule.to, rule.when)));
    for (const pair of fromCode) {
        if (!fromYaml.has(pair))
            problems.push(`Fix: config/transitions.yaml is missing ${pair.replaceAll("|", " ")}.`);
    }
    for (const pair of fromYaml) {
        if (!fromCode.has(pair))
            problems.push(`Fix: config/transitions.yaml has an extra move ${pair.replaceAll("|", " ")}.`);
    }
    if ("states" in document && Array.isArray(document.states)) {
        const yamlStates = document.states.map((state) => String(state));
        if (yamlStates.join(",") !== states.join(",")) {
            problems.push("Fix: config/transitions.yaml states must equal the 11 states in the state machine, in the same order.");
        }
    }
    const base = parse(readFileSync(join(root, "config/base.yaml"), "utf8"));
    const baseLimit = typeof base === "object" && base !== null && "state_machine" in base &&
        typeof base.state_machine === "object" && base.state_machine !== null &&
        "retry_limit" in base.state_machine
        ? base.state_machine.retry_limit
        : undefined;
    if (baseLimit !== defaultRetryLimit) {
        problems.push(`Fix: config/base.yaml state_machine.retry_limit must be ${defaultRetryLimit} to match the state machine.`);
    }
    if (typeof baseLimit === "number" && (baseLimit < retryLimitMin || baseLimit > retryLimitMax)) {
        problems.push(`Fix: retry_limit must stay between ${retryLimitMin} and ${retryLimitMax}.`);
    }
    const spec = readFileSync(join(root, "specs/platform/2026-12-16-prototype-design.md"), "utf8");
    const edges = mermaidEdges(spec);
    const mermaidPairs = new Set(edges.map((edge) => `${stateFromMermaidName(edge.from)}->${stateFromMermaidName(edge.to)}`));
    const codePairs = new Set(moveRules.map((rule) => `${rule.from}->${rule.to}`));
    for (const pair of codePairs) {
        if (!mermaidPairs.has(pair)) {
            problems.push(`Fix: the Mermaid block in the platform spec is missing ${pair}.`);
        }
    }
    for (const pair of mermaidPairs) {
        if (!codePairs.has(pair)) {
            problems.push(`Fix: the Mermaid block in the platform spec has an extra move ${pair}.`);
        }
    }
    if (mermaidPairs.size !== 24) {
        problems.push(`Fix: the Mermaid block has ${mermaidPairs.size} moves. The state machine has 24.`);
    }
    return problems;
}
export function teamFolderProblems(root) {
    const problems = [];
    for (const team of approvedTeams(root)) {
        const teamFile = join(root, "config/teams", team, "team.yaml");
        if (!existsSync(teamFile))
            continue;
        const document = parse(readFileSync(teamFile, "utf8"));
        const name = typeof document === "object" && document !== null && "team" in document ? document.team : undefined;
        if (name !== team) {
            problems.push(`Fix: config/teams/${team}/team.yaml must set team: ${team}. The folder name is the team name.`);
        }
        problems.push(...overlayProblems(teamFile));
    }
    return problems;
}
export function configProblems(root) {
    const bin = checkJsonschemaBin(root);
    const problems = [];
    const files = [
        { schema: "config/schema/base.schema.json", file: "config/base.yaml" },
        { schema: "config/schema/transitions.schema.json", file: "config/transitions.yaml" },
    ];
    for (const team of approvedTeams(root)) {
        files.push({ schema: "config/schema/team.schema.json", file: `config/teams/${team}/team.yaml` }, { schema: "config/schema/routines.schema.json", file: `config/teams/${team}/routines.yaml` });
    }
    for (const entry of files) {
        const file = join(root, entry.file);
        const schema = join(root, entry.schema);
        const result = validateSchema(bin, schema, file);
        if (!result.ok)
            problems.push(result.message);
        problems.push(...secretProblems(file));
    }
    problems.push(...transitionDrift(root));
    problems.push(...teamFolderProblems(root));
    problems.push(...passwordProblems(root));
    return problems;
}
function passwordProblems(root) {
    const document = parse(readFileSync(join(root, "config/base.yaml"), "utf8"));
    const passwords = typeof document === "object" && document !== null && "secrets" in document &&
        typeof document.secrets === "object" && document.secrets !== null &&
        "team_passwords" in document.secrets &&
        typeof document.secrets.team_passwords === "object" && document.secrets.team_passwords !== null
        ? document.secrets.team_passwords
        : {};
    const problems = [];
    for (const team of approvedTeams(root)) {
        const expected = `secret://team-${team}-password`;
        const value = team in passwords ? passwords[team] : undefined;
        if (value !== expected) {
            problems.push(`Fix: set secrets.team_passwords.${team} to ${expected} in config/base.yaml. Do not commit the password.`);
        }
    }
    return problems;
}
if (isDirectRun(import.meta.url)) {
    try {
        const problems = configProblems(repoRoot(import.meta.url));
        if (problems.length === 0) {
            console.log("config: ok");
        }
        else {
            for (const problem of problems)
                console.error(problem);
            process.exit(1);
        }
    }
    catch (error) {
        const message = error instanceof Error ? error.message : "config check failed";
        console.error(message);
        process.exit(1);
    }
}
