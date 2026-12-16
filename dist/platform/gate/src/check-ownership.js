import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { loadIdentities } from "./identities.js";
import { isDirectRun } from "./is-main.js";
import { repoRoot } from "./repo-root.js";
import { layoutProblems } from "./layout.js";
import { approvedTeams, assertApprovedTeams, discoverTeamDirs, unexpectedTeamRootProblems } from "./teams.js";
const shadowCodeowners = [".github/CODEOWNERS", "docs/CODEOWNERS"];
function shadowProblems(root) {
    const problems = [];
    for (const file of shadowCodeowners) {
        if (!existsSync(join(root, file)))
            continue;
        problems.push(`Fix: remove ${file}. GitHub reads .github/CODEOWNERS before /CODEOWNERS, and docs/CODEOWNERS can replace it too. The gate only allows the root CODEOWNERS file.`);
    }
    return problems;
}
export function parseCodeowners(text) {
    const lines = [];
    for (const raw of text.split("\n")) {
        const line = raw.trim();
        if (line === "" || line.startsWith("#"))
            continue;
        const parts = line.split(/\s+/);
        const pattern = parts[0];
        if (pattern === undefined)
            continue;
        lines.push({ pattern, owners: parts.slice(1).filter((part) => part.startsWith("@")) });
    }
    return lines;
}
const platformPatterns = [
    "/platform/",
    "/platform/gate/",
    "/deploy/",
    "/config/base.yaml",
    "/config/schema/",
    "/config/transitions.yaml",
    "/config/",
    "/specs/platform/",
    "/.github/",
    "/CODEOWNERS",
    "/Makefile",
    "/trio.config.yaml",
    "/packages/",
    "/template/",
    "/migrations/",
];
const appPatterns = ["/.github/", "/CODEOWNERS", "/deploy/"];
export function checkOwnership(root) {
    const text = readFileSync(join(root, "CODEOWNERS"), "utf8");
    const teams = approvedTeams(root);
    const problems = [
        ...layoutProblems(root),
        ...assertApprovedTeams(discoverTeamDirs(root), teams),
        ...unexpectedTeamRootProblems(root),
        ...shadowProblems(root),
    ];
    if (!text.includes("Placeholder owner: @gwasan")) {
        problems.push("Fix: note in a CODEOWNERS comment that @gwasan is the placeholder owner, and that a GitHub App identity can be added later in config/base.yaml.");
    }
    const lines = parseCodeowners(text);
    const identities = loadIdentities(root);
    const userLogins = identities
        .filter((identity) => identity.kind === "user")
        .map((identity) => identity.login);
    const framework = existsSync(join(root, "platform/gate/src/teams.ts"));
    const required = [
        ...(framework ? platformPatterns : appPatterns),
        ...teams.flatMap((team) => [
            `/apis/${team}/`,
            `/screens/${team}/`,
            `/specs/${team}/`,
            `/config/teams/${team}/`,
        ]),
    ];
    const expected = new Set(required);
    const seen = new Set();
    for (const line of lines) {
        if (!expected.has(line.pattern)) {
            const rendered = [line.pattern, ...line.owners].join(" ");
            problems.push(`Fix: remove this CODEOWNERS line: ${rendered}. The ownership check does not expect it. An extra line such as * @other would take over every team.`);
            continue;
        }
        if (seen.has(line.pattern)) {
            problems.push(`Fix: ${line.pattern} is listed more than once in CODEOWNERS. Keep one line. A later line overrides the earlier one.`);
        }
        seen.add(line.pattern);
        if (line.owners.length === 0) {
            problems.push(`Fix: ${line.pattern} in CODEOWNERS needs an owner, for example @gwasan.`);
            continue;
        }
        for (const owner of line.owners) {
            const login = owner.slice(1);
            const known = identities.find((identity) => identity.kind === "user" && identity.login.toLowerCase() === login.toLowerCase());
            if (known === undefined) {
                problems.push(`Fix: ${owner} on ${line.pattern} is not a kind: user identity in config/base.yaml. Add the identity or change the line. A GitHub App is configured as kind: github_app and is not written into CODEOWNERS.`);
            }
        }
    }
    const owner = userLogins[0] ?? "gwasan";
    for (const pattern of required) {
        if (seen.has(pattern))
            continue;
        problems.push(`Fix: add this line to CODEOWNERS: ${pattern} @${owner}`);
    }
    return problems;
}
if (isDirectRun(import.meta.url)) {
    const problems = checkOwnership(repoRoot(import.meta.url));
    if (problems.length === 0) {
        console.log("ownership: ok");
    }
    else {
        for (const problem of problems)
            console.error(problem);
        process.exit(1);
    }
}
