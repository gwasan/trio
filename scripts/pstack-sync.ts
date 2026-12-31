import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

import {
  LOCK_PATH, SKILLS_PATH, STALE_DAYS, UPSTREAM_REPO, Upstream,
  allowedSyncPath, isStale, readLock, sameFiles, writeSnapshot,
  type Snapshot,
} from "../platform/gate/src/pstack.ts";

type Pull = {
  number: number;
  html_url: string;
  title: string;
  state: string;
  draft: boolean;
  changed_files: number;
  user: { login: string };
  head: { ref: string; sha: string; repo: { full_name: string } | null };
  base: { ref: string; sha: string };
};
type PullFile = { filename: string; previous_filename?: string };
type Issue = { number: number; html_url: string; title: string; pull_request?: unknown };
type Run = { id: number; head_sha: string; status: string; conclusion: string | null; html_url: string; display_title: string };
type Job = { name: string; conclusion: string | null };

const root = process.cwd();

function env(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === "") throw new Error("Fix: " + name + " is required.");
  return value;
}

function bytes(args: readonly string[]): Buffer {
  return execFileSync("git", [...args], { cwd: root, maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
}

function git(args: readonly string[]): string {
  return bytes(args).toString("utf8").trimEnd();
}

function api<T>(method: string, path: string, body?: unknown): T {
  const args = ["api", "--method", method, path];
  if (body !== undefined) args.push("--input", "-");
  const output = execFileSync("gh", args, {
    cwd: root,
    encoding: "utf8",
    input: body === undefined ? "" : JSON.stringify(body),
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["pipe", "pipe", "pipe"],
  });
  return (output.trim() === "" ? undefined : JSON.parse(output)) as T;
}

function pages<T>(path: string): T[] {
  const all: T[] = [];
  for (let page = 1; ; page += 1) {
    const batch = api<T[]>("GET", path + (path.includes("?") ? "&" : "?") + "per_page=100&page=" + String(page));
    all.push(...batch);
    if (batch.length < 100) return all;
  }
}

function errorText(error: unknown): string {
  if (error instanceof Error) {
    const stderr = (error as Error & { stderr?: unknown }).stderr;
    return error.message + (typeof stderr === "string" && stderr !== "" ? "\n" + stderr : "");
  }
  return String(error);
}

function summary(text: string): void {
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, text + "\n");
}

function tree(ref: string): string {
  return git(["ls-tree", "-r", "--full-tree", ref, "--", LOCK_PATH, SKILLS_PATH]);
}

const repository = env("GITHUB_REPOSITORY");
const base = env("GITHUB_REF_NAME");
const repo = "repos/" + repository;
const syncRunUrl = "https://github.com/" + repository + "/actions/runs/" + env("GITHUB_RUN_ID");

function report(kind: string, body: string): void {
  const title = "pstack sync " + kind + (base === "main" ? "" : " (" + base + ")");
  console.log("::error::" + title);
  const existing = pages<Issue>(repo + "/issues?state=open").find((issue) => issue.pull_request === undefined && issue.title === title);
  if (existing !== undefined) {
    api("PATCH", repo + "/issues/" + String(existing.number), { body });
    summary("Updated issue: " + existing.html_url);
  } else {
    const created = api<Issue>("POST", repo + "/issues", { title, body });
    summary("Opened issue: " + created.html_url);
  }
}

function resolveIssue(kind: string): void {
  const title = "pstack sync " + kind + (base === "main" ? "" : " (" + base + ")");
  for (const issue of pages<Issue>(repo + "/issues?state=open")) {
    if (issue.pull_request === undefined && issue.title === title) {
      api("PATCH", repo + "/issues/" + String(issue.number), { state: "closed", state_reason: "completed" });
    }
  }
}

function openPulls(): Pull[] {
  return pages<Pull>(repo + "/pulls?state=open&base=" + encodeURIComponent(base)).filter(
    (pull) => pull.head.repo?.full_name === repository && pull.head.ref.startsWith("automation/pstack-sync-"),
  );
}

function pullFiles(number: number): PullFile[] {
  return pages<PullFile>(repo + "/pulls/" + String(number) + "/files");
}

function verifyPull(number: number, latest: Snapshot, skills: readonly string[]): Pull {
  const pull = api<Pull>("GET", repo + "/pulls/" + String(number));
  if (
    pull.state !== "open" || pull.draft || pull.base.ref !== base ||
    pull.head.repo?.full_name !== repository || !pull.head.ref.startsWith("automation/pstack-sync-") ||
    pull.user.login !== "github-actions[bot]"
  ) {
    throw new Error("Pull request is not an open, ready pstack sync created by this workflow.");
  }
  const files = pullFiles(number);
  if (files.length === 0 || files.length !== pull.changed_files) throw new Error("Could not verify every changed file in the pull request.");
  const bad: string[] = [];
  for (const file of files) {
    for (const path of [file.filename, ...(file.previous_filename === undefined ? [] : [file.previous_filename])]) {
      if (!allowedSyncPath(path)) bad.push(path);
    }
  }
  if (bad.length > 0) throw new Error("Automatic merge refused. The pull request changes other paths: " + bad.join(", "));
  const local = git(["status", "--porcelain"]);
  if (local !== "") throw new Error("Sync checkout is not clean.");
  git(["fetch", "--quiet", "--no-tags", "origin", pull.head.sha, "+refs/heads/" + base + ":refs/remotes/origin/" + base]);
  const actualDiff = git(["diff", "--name-only", "--no-renames", "-z", "origin/" + base + "..." + pull.head.sha]).split("\0").filter(Boolean);
  const forbidden = actualDiff.filter((path) => !allowedSyncPath(path));
  if (forbidden.length > 0) throw new Error("Automatic merge refused. The branch changes other paths: " + forbidden.join(", "));

  const upstreamLock = JSON.parse(bytes(["show", pull.head.sha + ":" + LOCK_PATH]).toString("utf8")) as ReturnType<typeof readLock>;
  if (
    typeof upstreamLock.commit !== "string" || !/^[0-9a-f]{40}$/.test(upstreamLock.commit) ||
    !sameFiles(upstreamLock, latest) || JSON.stringify(upstreamLock.skills) !== JSON.stringify(skills)
  ) {
    throw new Error("The pull request lock does not match the current upstream files.");
  }

  const listing = git(["ls-tree", "-r", "--full-tree", "-z", pull.head.sha, "--", SKILLS_PATH]).split("\0").filter(Boolean);
  if (listing.length !== latest.size) throw new Error("The pull request has a different set of vendored files.");
  for (const entry of listing) {
    const tab = entry.indexOf("\t");
    const [mode, type, object] = entry.slice(0, tab).split(" ");
    const path = entry.slice(tab + 1);
    const expected = latest.get(path);
    if (expected === undefined || type !== "blob" || object === undefined || mode !== expected.mode) {
      throw new Error("The pull request differs from upstream: " + path);
    }
    if (!bytes(["cat-file", "blob", object]).equals(expected.data)) throw new Error("The pull request differs from upstream: " + path);
  }
  return pull;
}

async function runCi(pull: Pull, baseSha: string): Promise<Run> {
  const request = "pstack-" + String(pull.number) + "-" + env("GITHUB_RUN_ID") + "-" + String(Date.now());
  const dispatched = api<{ workflow_run_id?: number } | undefined>(
    "POST",
    repo + "/actions/workflows/gate.yml/dispatches",
    {
      ref: pull.head.ref,
      return_run_details: true,
      inputs: {
        sync_pr: String(pull.number),
        sync_base: baseSha,
        sync_head: pull.head.sha,
        sync_request: request,
      },
    },
  );
  let run: Run | undefined;
  for (let attempt = 0; attempt < 20 && run === undefined; attempt += 1) {
    if (dispatched?.workflow_run_id !== undefined) {
      run = api<Run>("GET", repo + "/actions/runs/" + String(dispatched.workflow_run_id));
      break;
    }
    await sleep(3000);
    const listed = api<{ workflow_runs: Run[] }>(
      "GET",
      repo + "/actions/workflows/gate.yml/runs?event=workflow_dispatch&per_page=100&head_sha=" + pull.head.sha,
    );
    run = listed.workflow_runs.find((candidate) => candidate.display_title === "gate " + request);
  }
  if (run === undefined) throw new Error("The dispatched gate workflow could not be found.");
  const id = run.id;
  summary("Gate run: " + run.html_url);
  const deadline = Date.now() + 100 * 60 * 1000;
  while (run.status !== "completed") {
    if (Date.now() > deadline) throw new Error("Gate timed out: " + run.html_url);
    await sleep(30000);
    run = api<Run>("GET", repo + "/actions/runs/" + String(id));
  }
  if (run.head_sha !== pull.head.sha) throw new Error("Gate ran on a different commit: " + run.html_url);
  if (run.conclusion !== "success") throw new Error("Gate finished with " + String(run.conclusion) + ": " + run.html_url);
  const jobs: Job[] = [];
  for (let page = 1; ; page += 1) {
    const batch = api<{ jobs: Job[] }>("GET", repo + "/actions/runs/" + String(id) + "/jobs?filter=latest&per_page=100&page=" + String(page)).jobs;
    jobs.push(...batch);
    if (batch.length < 100) break;
  }
  for (const required of ["gate", "playwright-mcp", "adopt / gate"]) {
    if (!jobs.some((job) => job.name === required && job.conclusion === "success")) {
      throw new Error("Gate job " + required + " did not succeed: " + run.html_url);
    }
  }
  if (jobs.some((job) => job.conclusion !== "success")) throw new Error("A gate job did not succeed: " + run.html_url);
  return run;
}

async function main(): Promise<void> {
  const upstream = new Upstream();
  let active: Pull | undefined;
  try {
    try {
      const lock = readLock(root);
      const baseSha = git(["rev-parse", "HEAD"]);
      const latestSha = upstream.fetch();
      const skills = lock.skills;
      const latest = upstream.snapshot(latestSha, skills);
      const existing = openPulls();
      if (sameFiles(lock, latest) && existing.length === 0) {
        summary("pstack is up to date. Upstream main: " + latestSha);
        resolveIssue("stale");
        return;
      }
      if (existing.length > 1) throw new Error("More than one pstack sync pull request is open for " + base + ".");
      active = existing[0];
      if (active === undefined) {
        const old7 = lock.commit.slice(0, 7);
        const new7 = latestSha.slice(0, 7);
        const title = "chore: sync pstack " + old7 + ".." + new7;
        const branch = "automation/pstack-sync-" + old7 + "-" + new7 + "-" + env("GITHUB_RUN_ID") + "-" + env("GITHUB_RUN_ATTEMPT");
        writeSnapshot(root, latestSha, skills, latest);
        git(["add", "--all", "--", SKILLS_PATH, LOCK_PATH]);
        const changed = git(["diff", "--cached", "--name-only", "--no-renames", "-z"]).split("\0").filter(Boolean);
        if (changed.length === 0 || changed.some((path) => !allowedSyncPath(path))) {
          throw new Error("Refusing to create a sync commit with unexpected changes.");
        }
        git(["switch", "--quiet", "-c", branch]);
        git([
          "-c", "user.name=github-actions[bot]",
          "-c", "user.email=41898282+github-actions[bot]@users.noreply.github.com",
          "commit", "--quiet", "-m", title,
        ]);
        git(["push", "--quiet", "origin", "HEAD:refs/heads/" + branch]);
        const compare = "https://github.com/" + UPSTREAM_REPO + "/compare/" + lock.commit + "..." + latestSha;
        const diff = upstream.diff(lock.commit, latestSha, skills);
        const fence = "~".repeat(4);
        const included = diff.length <= 20000 && !diff.includes(fence);
        const body = [
          "Syncs the vendored pstack skills from " + UPSTREAM_REPO + ".",
          "",
          "[Upstream comparison](" + compare + ")",
          "",
          included ? fence + "diff\n" + diff + "\n" + fence : "The upstream diff is too large to include here. See the comparison above.",
          "",
          "This workflow automatically merges the pull request only after the full gate succeeds and every changed path is under .opencode/skills/ or is " + LOCK_PATH + ".",
        ].join("\n");
        active = api<Pull>("POST", repo + "/pulls", { title, head: branch, base, body });
        git(["switch", "--quiet", "--detach", baseSha]);
      }
      summary("Sync pull request: " + active.html_url);
      resolveIssue("stale");

      const verified = verifyPull(active.number, latest, skills);
      git(["fetch", "--quiet", "--no-tags", "origin", "+refs/heads/" + base + ":refs/remotes/origin/" + base]);
      const currentBase = git(["rev-parse", "origin/" + base]);
      if (tree(currentBase) !== tree(baseSha)) throw new Error("The base branch changed its pstack files. No automatic merge.");

      await runCi(verified, currentBase);

      const after = verifyPull(verified.number, latest, skills);
      if (after.head.sha !== verified.head.sha) throw new Error("The pull request changed while the gate was running.");
      git(["fetch", "--quiet", "--no-tags", "origin", "+refs/heads/" + base + ":refs/remotes/origin/" + base]);
      if (tree("origin/" + base) !== tree(currentBase)) throw new Error("The base branch changed its pstack files while the gate was running.");

      if (process.env.PSTACK_MERGE === "false") {
        summary("Gate passed. Automatic merge is disabled for this manual run.");
      } else {
        const merged = api<{ merged: boolean; message: string }>("PUT", repo + "/pulls/" + String(after.number) + "/merge", {
          sha: after.head.sha,
          merge_method: "squash",
          commit_title: after.title + " (#" + String(after.number) + ")",
        });
        if (!merged.merged) throw new Error("Merge failed: " + merged.message);
        summary("Merged " + after.html_url);
      }
      resolveIssue("failed");
    } catch (error) {
      process.exitCode = 1;
      console.error(errorText(error));
      report(
        "failed",
        "The pstack sync did not complete. Any sync pull request remains open for review.\n\n" +
        (active === undefined ? "" : "Pull request: " + active.html_url + "\n\n") +
        "Run: " + syncRunUrl + "\n\n" + errorText(error).slice(0, 8000),
      );
    }

    if (process.exitCode === 1) {
      const lock = readLock(root);
      const latestSha = upstream.fetch();
      if (!sameFiles(lock, upstream.snapshot(latestSha, lock.skills))) {
        const first = upstream.firstChange(lock.commit, latestSha, lock.skills);
        if (isStale(first?.date, Date.now(), openPulls().length > 0)) {
          report(
            "stale",
            "The pstack pin " + lock.commit + " has been behind " + UPSTREAM_REPO + " for more than " + String(STALE_DAYS) +
            " days, and no sync pull request is open.\n\nFirst pending upstream change: " + String(first?.date) +
            "\n\nRun: " + syncRunUrl,
          );
        }
      }
    }
  } finally {
    upstream.close();
  }
}

main().catch((error: unknown) => {
  console.error(errorText(error));
  process.exitCode = 1;
});
