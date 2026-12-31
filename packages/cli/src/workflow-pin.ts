import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";

import { trioVersion } from "./version.ts";

export const TRIO_WORKFLOW = "gwasan/trio/.github/workflows/gate-reusable.yml";
const COMMIT = /^[0-9a-f]{40}$/;

export function trioWorkflowReference(commit: string, version: string): string {
  return TRIO_WORKFLOW + "@" + commit + " # v" + version;
}

function run(command: string, args: readonly string[]): string | undefined {
  try {
    return execFileSync(command, [...args], {
      encoding: "utf8",
      timeout: 15000,
      stdio: ["ignore", "pipe", "ignore"],
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    }).trim();
  } catch {
    return undefined;
  }
}

function valid(value: string | undefined): string | undefined {
  return value !== undefined && COMMIT.test(value) ? value : undefined;
}

function tagCommit(trio: string, version: string): string | undefined {
  if (existsSync(join(trio, ".git"))) {
    const local = valid(run("git", ["-C", trio, "rev-parse", "--verify", "--quiet", "refs/tags/v" + version + "^{commit}"]));
    if (local !== undefined) return local;
  }
  const tag = "refs/tags/v" + version;
  const remote = run("git", ["ls-remote", "https://github.com/gwasan/trio.git", tag, tag + "^{}"]);
  if (remote === undefined) return undefined;
  const rows = new Map<string, string>();
  for (const line of remote.split("\n")) {
    const [sha, ref] = line.split(/\s+/);
    if (sha !== undefined && ref !== undefined) rows.set(ref, sha);
  }
  return valid(rows.get(tag + "^{}") ?? rows.get(tag));
}

function installedCommit(trio: string): string | undefined {
  if (existsSync(join(trio, ".git"))) {
    const head = valid(run("git", ["-C", trio, "rev-parse", "HEAD"]));
    if (head !== undefined) return head;
  }
  const built = join(trio, "dist/source-commit.json");
  if (existsSync(built)) {
    try {
      const data = JSON.parse(readFileSync(built, "utf8")) as { commit?: unknown };
      if (typeof data.commit === "string" && COMMIT.test(data.commit)) return data.commit;
    } catch {
      return undefined;
    }
  }
  return valid(/(?:git\+|\/)([0-9a-f]{40})(?:\/|$)/.exec(realpathSync(trio))?.[1]);
}

export function resolveTrioWorkflowCommit(trio: string, version: string): string {
  if (version === trioVersion(trio)) {
    const installed = installedCommit(trio);
    if (installed !== undefined) return installed;
    const template = join(trio, "template/app/.github/workflows/gate.yml");
    if (existsSync(template)) {
      const text = readFileSync(template, "utf8");
      const match = /gwasan\/trio\/\.github\/workflows\/gate-reusable\.yml@([0-9a-f]{40}) # v([0-9]+\.[0-9]+\.[0-9]+)/.exec(text);
      if (match?.[2] === version) {
        const commit = valid(match[1]);
        if (commit !== undefined) return commit;
      }
    }
  }
  const released = tagCommit(trio, version);
  if (released !== undefined) return released;
  throw new Error("Fix: could not find the Trio commit for v" + version + ". Install Trio from that release and retry.");
}
