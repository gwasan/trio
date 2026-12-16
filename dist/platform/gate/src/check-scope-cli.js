import { spawnSync } from "node:child_process";
import { checkScope, identityFromGithub } from "./check-scope.js";
import { loadIdentities } from "./identities.js";
import { isDirectRun } from "./is-main.js";
import { repoRoot } from "./repo-root.js";
import { approvedTeams } from "./teams.js";
export function approvalsFromReviews(reviews, headSha) {
    const latest = new Map();
    for (const review of reviews) {
        if (review.commit_id !== headSha)
            continue;
        const login = review.user?.login;
        if (login === undefined)
            continue;
        const previous = latest.get(login);
        const at = review.submitted_at ?? "";
        if (previous === undefined || at > (previous.submitted_at ?? ""))
            latest.set(login, review);
    }
    const approvals = [];
    for (const review of latest.values()) {
        if (review.state !== "APPROVED")
            continue;
        const login = review.user?.login;
        const type = review.user?.type;
        if (login === undefined || type === undefined)
            continue;
        approvals.push(identityFromGithub(login, type));
    }
    return approvals;
}
function changedFiles(root, base, head) {
    const result = spawnSync("git", ["diff", "--name-only", `${base}...${head}`], {
        cwd: root,
        encoding: "utf8",
    });
    if (result.status !== 0) {
        throw new Error(`Fix: git diff ${base}...${head} failed. The scope check fails closed.\n${result.stderr}`);
    }
    return result.stdout.split("\n").map((line) => line.trim()).filter((line) => line !== "");
}
export function reviewsFromPages(parsed) {
    if (!Array.isArray(parsed)) {
        throw new Error("Fix: the reviews response was not a list. The scope check fails closed.");
    }
    const reviews = [];
    for (const page of parsed) {
        if (Array.isArray(page)) {
            for (const review of page)
                reviews.push(review);
        }
        else {
            reviews.push(page);
        }
    }
    return reviews;
}
function reviewsFromGitHub(repository, number) {
    const result = spawnSync("gh", ["api", "--paginate", "--slurp", `repos/${repository}/pulls/${number}/reviews?per_page=100`], { encoding: "utf8" });
    if (result.status !== 0) {
        throw new Error(`Fix: could not read pull request reviews, so the scope check fails closed.\n${result.stderr}`);
    }
    return reviewsFromPages(JSON.parse(result.stdout));
}
export function runScopeCheck(root, env) {
    const number = env.PR_NUMBER;
    if (number === undefined || number === "") {
        if (env.CI === "true") {
            return ["Fix: PR_NUMBER is missing in CI. The scope check fails closed."];
        }
        console.log("scope: no pull request context. Fixture tests cover cross-team approval.");
        return [];
    }
    const authorLogin = env.PR_AUTHOR;
    const authorType = env.PR_AUTHOR_TYPE ?? "User";
    const base = env.BASE_SHA;
    const head = env.HEAD_SHA;
    const repository = env.REPOSITORY ?? env.GITHUB_REPOSITORY;
    if (authorLogin === undefined || base === undefined || head === undefined || repository === undefined) {
        return ["Fix: PR_AUTHOR, BASE_SHA, HEAD_SHA, and REPOSITORY are required. The scope check fails closed."];
    }
    const files = changedFiles(root, base, head);
    const approvals = env.APPROVALS_JSON !== undefined
        ? JSON.parse(env.APPROVALS_JSON)
        : approvalsFromReviews(reviewsFromGitHub(repository, number), head);
    const result = checkScope({
        files,
        author: identityFromGithub(authorLogin, authorType),
        approvals,
        identities: loadIdentities(root),
    }, approvedTeams(root));
    return result.ok ? [] : [result.message];
}
if (isDirectRun(import.meta.url)) {
    try {
        const problems = runScopeCheck(repoRoot(import.meta.url), process.env);
        if (problems.length === 0) {
            console.log("scope: ok");
        }
        else {
            for (const problem of problems)
                console.error(problem);
            process.exit(1);
        }
    }
    catch (error) {
        const message = error instanceof Error ? error.message : "scope check failed";
        console.error(message);
        process.exit(1);
    }
}
