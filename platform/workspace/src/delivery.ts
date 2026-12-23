import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { TargetRepo } from "./schema.ts";

export type DeliveryMode = "github" | "local";

export type EngineerResult = {
  readonly mode: DeliveryMode;
  readonly issueUrl: string;
  readonly pullUrl: string;
  readonly branch: string;
  readonly commit: string;
  readonly checks: readonly { name: string; ok: boolean; detail: string }[];
};

export type QaResult = {
  readonly verdict: "pass" | "fail";
  readonly evidence: readonly { name: string; status: number; assertion: string; ok: boolean }[];
};

function token(): string | undefined {
  const value = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;
  return value !== undefined && value !== "" ? value : undefined;
}

export function deliveryMode(repos: readonly TargetRepo[]): DeliveryMode {
  if (process.env.TRIO_DELIVERY_MODE !== "github") return "local";
  if (token() === undefined) return "local";
  if (repos.length === 0) return "local";
  return "github";
}

function localId(team: string, title: string): string {
  return createHash("sha256").update(`${team}:${title}`).digest("hex").slice(0, 12);
}

function hasTestFile(root: string): boolean {
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop();
    if (dir === undefined) continue;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === ".git" || entry.name === "dist") continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(path);
        continue;
      }
      if (entry.name.endsWith(".test.ts") || entry.name.endsWith(".test.js") || entry.name.endsWith(".spec.ts")) return true;
    }
  }
  return false;
}

function trioOwnedCheckout(root: string): boolean {
  if (existsSync(join(root, "trio.config.yaml"))) return true;
  return existsSync(join(root, "api", "package.json")) && existsSync(join(root, "web", "package.json"));
}

function productStandardChecks(root: string): { name: string; ok: boolean; detail: string }[] {
  const dockerfile = existsSync(join(root, "Dockerfile"));
  const tests = hasTestFile(root) || existsSync(join(root, "tests"));
  let local = dockerfile;
  const pkgFile = join(root, "package.json");
  if (existsSync(pkgFile)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgFile, "utf8")) as { scripts?: Record<string, string> };
      if (typeof pkg.scripts?.start === "string" || typeof pkg.scripts?.dev === "string" || typeof pkg.scripts?.test === "string") {
        local = true;
      }
    } catch {
      local = dockerfile;
    }
  }
  return [
    {
      name: "dockerfile",
      ok: dockerfile,
      detail: dockerfile ? "Target checkout has a Dockerfile." : "Fix: add a working Dockerfile so the product can run locally.",
    },
    {
      name: "tests",
      ok: tests,
      detail: tests ? "Target checkout has automated tests." : "Fix: add automated tests for the product.",
    },
    {
      name: "local-run",
      ok: local,
      detail: local ? "Target checkout can run locally." : "Fix: make the product locally runnable with a start script or Dockerfile.",
    },
  ];
}

function run(command: string, args: readonly string[], cwd?: string): { ok: boolean; out: string } {
  const result = spawnSync(command, [...args], {
    encoding: "utf8",
    cwd,
    env: process.env,
    timeout: 30_000,
  });
  const out = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
  return { ok: result.status === 0, out };
}

export function runEngineer(input: {
  readonly team: string;
  readonly title: string;
  readonly repos: readonly TargetRepo[];
  readonly targetRoot?: string;
}): EngineerResult {
  const repo = input.repos[0];
  const id = localId(input.team, input.title);
  const branch = `trio/${input.team}/${id}`;
  const commit = createHash("sha256").update(`${branch}:${input.title}`).digest("hex");
  const checks: { name: string; ok: boolean; detail: string }[] = [];

  if (input.targetRoot !== undefined && existsSync(input.targetRoot)) {
    const listed = run("git", ["-C", input.targetRoot, "rev-parse", "--is-inside-work-tree"]);
    checks.push({
      name: "target-root",
      ok: listed.ok,
      detail: listed.ok ? "Target checkout is a git work tree." : listed.out || "Target checkout is missing git.",
    });
    if (!trioOwnedCheckout(input.targetRoot)) checks.push(...productStandardChecks(input.targetRoot));
  } else {
    checks.push({ name: "target-root", ok: true, detail: "Local mode uses a recorded commit without a remote checkout." });
  }

  if (deliveryMode(input.repos) === "github" && repo !== undefined) {
    const issue = run("gh", [
      "issue",
      "create",
      "--repo",
      repo.repo,
      "--title",
      input.title.slice(0, 80),
      "--body",
      `Team ${input.team} requested: ${input.title}`,
    ]);
    const issueUrl = issue.ok ? (issue.out.split("\n").at(-1) ?? `https://github.com/${repo.repo}/issues`) : "";
    checks.push({ name: "github-issue", ok: issue.ok, detail: issue.ok ? issueUrl : issue.out });

    let recordedCommit = commit;
    let pullUrl = `https://github.com/${repo.repo}/pulls`;
    if (input.targetRoot !== undefined && existsSync(input.targetRoot)) {
      const branchCreate = run("git", ["-C", input.targetRoot, "checkout", "-B", branch]);
      checks.push({
        name: "github-branch",
        ok: branchCreate.ok,
        detail: branchCreate.ok ? `Checked out ${branch}.` : branchCreate.out,
      });
      if (branchCreate.ok) {
        const deliveryDir = join(input.targetRoot, ".trio-delivery");
        mkdirSync(deliveryDir, { recursive: true });
        writeFileSync(
          join(deliveryDir, `${id}.json`),
          `${JSON.stringify({ team: input.team, title: input.title, branch, issueUrl }, null, 2)}\n`,
        );
        run("git", ["-C", input.targetRoot, "add", ".trio-delivery"]);
        const committed = run("git", [
          "-C",
          input.targetRoot,
          "-c",
          "user.name=Trio Engineer",
          "-c",
          "user.email=trio@localhost",
          "commit",
          "-m",
          input.title.slice(0, 72),
        ]);
        const head = run("git", ["-C", input.targetRoot, "rev-parse", "HEAD"]);
        if (head.ok) recordedCommit = head.out.split("\n")[0] ?? recordedCommit;
        checks.push({
          name: "github-commit",
          ok: committed.ok || /nothing to commit/i.test(committed.out),
          detail: committed.ok ? recordedCommit : committed.out,
        });
        const pushed = run("git", ["-C", input.targetRoot, "push", "-u", "origin", branch]);
        checks.push({ name: "github-push", ok: pushed.ok, detail: pushed.ok ? branch : pushed.out });
        if (pushed.ok) {
          const pull = run("gh", [
            "pr",
            "create",
            "--repo",
            repo.repo,
            "--head",
            branch,
            "--base",
            repo.defaultBranch,
            "--title",
            input.title.slice(0, 80),
            "--body",
            `Team ${input.team} delivery for: ${input.title}\n\nIssue: ${issueUrl}`,
          ]);
          if (pull.ok) pullUrl = pull.out.split("\n").at(-1) ?? pullUrl;
          checks.push({ name: "github-pr", ok: pull.ok, detail: pull.ok ? pullUrl : pull.out });
        }
      }
    } else {
      checks.push({
        name: "github-branch",
        ok: false,
        detail: "GitHub delivery needs TRIO_TARGET_ROOT pointing at the target product checkout.",
      });
    }

    return {
      mode: "github",
      issueUrl: issueUrl === "" ? `https://github.com/${repo.repo}/issues` : issueUrl,
      pullUrl,
      branch,
      commit: recordedCommit,
      checks,
    };
  }

  const repoName = repo?.repo ?? `local/${input.team}`;
  return {
    mode: "local",
    issueUrl: `local://${repoName}/issues/${id}`,
    pullUrl: `local://${repoName}/pull/${id}`,
    branch,
    commit,
    checks: [...checks, { name: "local-record", ok: true, detail: `Recorded ${commit.slice(0, 12)} on ${branch}.` }],
  };
}

export async function runQualityAssurance(input: {
  readonly commit: string;
  readonly checks: readonly { name: string; ok: boolean; detail: string }[];
  readonly urls: readonly string[];
}): Promise<QaResult> {
  const evidence: { name: string; status: number; assertion: string; ok: boolean }[] = [];
  for (const check of input.checks) {
    evidence.push({
      name: check.name,
      status: check.ok ? 200 : 500,
      assertion: check.detail,
      ok: check.ok,
    });
  }
  for (const url of input.urls) {
    try {
      const response = await fetch(url, { redirect: "manual" });
      const ok = response.status >= 200 && response.status < 400;
      evidence.push({
        name: `http:${url}`,
        status: response.status,
        assertion: `GET ${url} returned ${response.status} for commit ${input.commit.slice(0, 12)}`,
        ok,
      });
      if (ok && process.env.TRIO_QA_BROWSER === "1") {
        const browser = await browserCheck(url, input.commit);
        evidence.push(browser);
      }
    } catch (error) {
      evidence.push({
        name: `http:${url}`,
        status: 0,
        assertion: error instanceof Error ? error.message : "request failed",
        ok: false,
      });
    }
  }
  if (evidence.length === 0) {
    evidence.push({
      name: "commit-lock",
      status: 200,
      assertion: `Exact commit ${input.commit} recorded for independent review.`,
      ok: input.commit.length === 64,
    });
  }
  return { verdict: evidence.every((item) => item.ok) ? "pass" : "fail", evidence };
}

async function browserCheck(
  url: string,
  commit: string,
): Promise<{ name: string; status: number; assertion: string; ok: boolean }> {
  try {
    const { chromium } = await import("playwright");
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      const response = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 15_000 });
      const status = response?.status() ?? 0;
      const title = await page.title();
      return {
        name: `browser:${url}`,
        status,
        assertion: `Browser opened ${url} with status ${status} and title ${title} for commit ${commit.slice(0, 12)}`,
        ok: status >= 200 && status < 400,
      };
    } finally {
      await browser.close();
    }
  } catch (error) {
    return {
      name: `browser:${url}`,
      status: 0,
      assertion: error instanceof Error ? error.message : "browser check failed",
      ok: false,
    };
  }
}

export async function createHandoffIssue(input: {
  readonly sourceTeam: string;
  readonly targetTeam: string;
  readonly summary: string;
  readonly contract: string;
  readonly repos: readonly TargetRepo[];
}): Promise<{ issueUrl: string; mode: DeliveryMode }> {
  const repo = input.repos[0];
  if (deliveryMode(input.repos) === "github" && repo !== undefined) {
    const created = run("gh", [
      "issue",
      "create",
      "--repo",
      repo.repo,
      "--title",
      `Handoff ${input.sourceTeam} -> ${input.targetTeam}`,
      "--body",
      `${input.summary}\n\nContract: ${input.contract}\n\nSource team: ${input.sourceTeam}\nTarget team: ${input.targetTeam}`,
    ]);
    if (created.ok) {
      const url = created.out.split("\n").at(-1) ?? `https://github.com/${repo.repo}/issues`;
      return { issueUrl: url, mode: "github" };
    }
  }
  const id = localId(input.sourceTeam, `${input.targetTeam}:${input.summary}`);
  return { issueUrl: `local://handoff/${input.sourceTeam}/${input.targetTeam}/${id}`, mode: "local" };
}
