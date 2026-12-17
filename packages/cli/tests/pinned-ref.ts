import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { trioRootFrom } from "../src/version.ts";

export function packageVersion(root: string): string {
  return (JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string }).version;
}

export function headCommit(repo: string): string {
  return execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
}

export function tagCommit(gitDir: string, version: string): string | undefined {
  try {
    return execFileSync("git", ["--git-dir", gitDir, "rev-parse", "--verify", `v${version}^{commit}`], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch {
    return undefined;
  }
}

// A tag push already has v<version>, and clone copies it into the temporary repo.
// Reuse that tag when it points at this commit. Otherwise create it here only.
export function ensureTempVersionTag(gitDir: string, version: string, sha: string): void {
  const name = `v${version}`;
  const current = tagCommit(gitDir, version);
  if (current === sha) return;
  if (current !== undefined) {
    execFileSync("git", ["--git-dir", gitDir, "tag", "-d", name], { stdio: "pipe" });
  }
  execFileSync("git", ["--git-dir", gitDir, "tag", name, sha], { stdio: "pipe" });
}

export function pinnedRefEnv(mirror: string, source = trioRootFrom(import.meta.url)): NodeJS.ProcessEnv {
  const version = packageVersion(source);
  const repo = join(mirror, "repo.git");
  execFileSync("git", ["clone", "--bare", "--shared", source, repo], { stdio: "pipe" });
  ensureTempVersionTag(repo, version, headCommit(source));
  return {
    ...process.env,
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `url.${repo}.insteadOf`,
    GIT_CONFIG_VALUE_0: "https://github.com/gwasan/trio.git",
  };
}
