import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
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
    return execFileSync("git", ["--git-dir", gitDir, "rev-parse", "--verify", `refs/tags/v${version}^{commit}`], {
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
  // A machine-level GitHub URL rewrite must not hide this mirror. The install
  // under test has to resolve the temporary v<version> tag to this commit.
  const config = join(mirror, "gitconfig");
  writeFileSync(
    config,
    [
      `[url "${repo}"]`,
      "\tinsteadOf = https://github.com/gwasan/trio.git",
      "\tinsteadOf = git@github.com:gwasan/trio.git",
      "\tinsteadOf = ssh://git@github.com/gwasan/trio.git",
      "",
    ].join("\n"),
  );
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_CONFIG_GLOBAL: config,
    GIT_CONFIG_NOSYSTEM: "1",
  };
  delete env.GIT_CONFIG_COUNT;
  for (const key of Object.keys(env)) {
    if (key.startsWith("GIT_CONFIG_KEY_") || key.startsWith("GIT_CONFIG_VALUE_")) delete env[key];
  }
  return env;
}
