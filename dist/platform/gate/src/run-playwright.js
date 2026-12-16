import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isDirectRun } from "./is-main.js";
import { repoRoot } from "./repo-root.js";
import { createTempDir, deleteTempDir } from "./temp-dir.js";
function isRecord(value) {
    return typeof value === "object" && value !== null;
}
function walkSuites(suites, problems) {
    for (const suite of suites) {
        if (!isRecord(suite))
            continue;
        const suiteFile = typeof suite.file === "string" ? suite.file : "";
        const specs = Array.isArray(suite.specs) ? suite.specs : [];
        for (const spec of specs) {
            if (!isRecord(spec))
                continue;
            const file = typeof spec.file === "string" ? spec.file : suiteFile;
            const tests = Array.isArray(spec.tests) ? spec.tests : [];
            for (const testCase of tests) {
                if (!isRecord(testCase))
                    continue;
                const results = Array.isArray(testCase.results) ? testCase.results : [];
                for (const result of results) {
                    if (!isRecord(result) || typeof result.retry !== "number" || result.retry <= 0)
                        continue;
                    problems.push(`Fix: ${file} ran with retry ${result.retry}. The gate sets Playwright retries to 0 and a test cannot raise that limit.`);
                }
            }
        }
        if (Array.isArray(suite.suites))
            walkSuites(suite.suites, problems);
    }
}
export function playwrightRetryProblems(report) {
    if (!isRecord(report)) {
        return ["Fix: the Playwright JSON report is missing. The gate cannot check retries."];
    }
    const problems = [];
    const config = isRecord(report.config) ? report.config : undefined;
    const projects = config !== undefined && Array.isArray(config.projects) ? config.projects : [];
    for (const project of projects) {
        if (!isRecord(project) || typeof project.retries !== "number" || project.retries <= 0)
            continue;
        const name = typeof project.name === "string" ? project.name : "unnamed";
        problems.push(`Fix: Playwright project ${name} reports retries ${project.retries}. The gate sets Playwright retries to 0.`);
    }
    if (Array.isArray(report.suites))
        walkSuites(report.suites, problems);
    return problems;
}
export function runPlaywright(args, cwd = repoRoot(import.meta.url)) {
    const dir = createTempDir("trio-playwright-");
    try {
        const reportPath = join(dir, "report.json");
        const env = { ...process.env, PLAYWRIGHT_JSON_OUTPUT_FILE: reportPath };
        const result = spawnSync("pnpm", ["exec", "playwright", "test", "--add-reporter=json", "--output", join(dir, "output"), ...args], { cwd, encoding: "utf8", env });
        const problems = existsSync(reportPath)
            ? playwrightRetryProblems(JSON.parse(readFileSync(reportPath, "utf8")))
            : ["Fix: the Playwright run did not write a JSON report. The gate cannot check retries."];
        const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}\n${problems.join("\n")}\n`;
        const child = result.status ?? 1;
        if (problems.length === 0)
            return { status: child, output };
        return { status: child === 0 ? 1 : child, output };
    }
    finally {
        deleteTempDir(dir);
    }
}
if (isDirectRun(import.meta.url)) {
    const result = runPlaywright([], repoRoot(import.meta.url));
    process.stdout.write(result.output);
    process.exit(result.status);
}
