import { spawnSync } from "node:child_process";

function blank(value: string | undefined): boolean {
  return value === undefined || value === "" || /^0+$/.test(value);
}

function git(root: string, args: readonly string[]): { readonly status: number; readonly stdout: string; readonly stderr: string } {
  const result = spawnSync("git", [...args], { cwd: root, encoding: "utf8" });
  return { status: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

export function resolveBase(root: string, env: NodeJS.ProcessEnv): string {
  if (!blank(env.BASE_SHA)) return env.BASE_SHA ?? "";
  for (const candidate of ["origin/main", "main"]) {
    if (git(root, ["rev-parse", "--verify", candidate]).status === 0) return candidate;
  }
  return "";
}

export function resolveHead(root: string, env: NodeJS.ProcessEnv): string {
  const named = blank(env.HEAD_SHA) ? "HEAD" : (env.HEAD_SHA ?? "HEAD");
  const result = git(root, ["rev-parse", named]);
  if (result.status !== 0) {
    throw new Error(`Fix: git rev-parse ${named} failed. The check fails closed.\n${result.stderr}`);
  }
  return result.stdout.trim();
}

/**
 * Files in the pull request diff. An empty list means the diff is empty or
 * cannot be read, and the caller runs every test rather than a subset.
 */
export function changedPaths(root: string, env: NodeJS.ProcessEnv): string[] {
  const base = resolveBase(root, env);
  if (base === "") return [];
  const head = blank(env.HEAD_SHA) ? "HEAD" : (env.HEAD_SHA ?? "HEAD");
  const result = git(root, ["diff", "--name-only", `${base}...${head}`]);
  if (result.status !== 0) return [];
  return result.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

export function headRef(root: string, env: NodeJS.ProcessEnv): string {
  if (!blank(env.HEAD_REF)) return env.HEAD_REF ?? "";
  if (!blank(env.GITHUB_HEAD_REF)) return env.GITHUB_HEAD_REF ?? "";
  const result = git(root, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (result.status !== 0) return "";
  return result.stdout.trim();
}

export function fileAt(root: string, rev: string, file: string): string | undefined {
  const result = git(root, ["show", `${rev}:${file}`]);
  if (result.status !== 0) return undefined;
  return result.stdout;
}

export function gitHas(root: string, rev: string, file: string): boolean {
  return git(root, ["cat-file", "-e", `${rev}:${file}`]).status === 0;
}

export function pathsAt(root: string, rev: string): string[] {
  const result = git(root, ["ls-tree", "-r", "--name-only", rev]);
  if (result.status !== 0) return [];
  return result.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

export function diffPatch(root: string, env: NodeJS.ProcessEnv): string {
  const base = resolveBase(root, env);
  const head = blank(env.HEAD_SHA) ? "HEAD" : (env.HEAD_SHA ?? "HEAD");
  if (base === "") {
    const shown = git(root, ["show", "--format=", "--patch", head]);
    if (shown.status !== 0) {
      throw new Error(`Fix: git show ${head} failed. The secrets check fails closed.\n${shown.stderr}`);
    }
    return shown.stdout;
  }
  const result = git(root, ["diff", "--no-ext-diff", "--unified=0", `${base}...${head}`]);
  if (result.status !== 0) {
    throw new Error(`Fix: git diff ${base}...${head} failed. The secrets check fails closed.\n${result.stderr}`);
  }
  return result.stdout;
}
