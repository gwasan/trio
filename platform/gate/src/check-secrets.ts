import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { isDirectRun } from "./is-main.ts";
import { diffPatch } from "./pr-diff.ts";
import { repoRoot } from "./repo-root.ts";
import { createTempDir, deleteTempDir } from "./temp-dir.ts";

const VERSION = "8.30.1";
const ARCHIVE = `gitleaks_${VERSION}_linux_x64.tar.gz`;
const URL = `https://github.com/gitleaks/gitleaks/releases/download/v${VERSION}/${ARCHIVE}`;
/** SHA-256 of the v8.30.1 linux x64 release archive. gitleaks is MIT. */
const SHA256 = "551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb";

export function assertSha256(file: string, expected: string, label: string): void {
  const hash = createHash("sha256").update(readFileSync(file)).digest("hex");
  if (hash !== expected) {
    throw new Error(`Fix: ${label} checksum mismatch. Expected ${expected}, got ${hash}. Refusing to run it.`);
  }
}

function gitleaksBinary(): string {
  if (process.platform !== "linux" || process.arch !== "x64") {
    throw new Error("Fix: the secrets scan uses the pinned gitleaks linux x64 binary. This machine is not linux x64.");
  }
  const cache = join(homedir(), ".cache", "trio");
  const archive = join(cache, ARCHIVE);
  const binary = join(cache, `gitleaks-${VERSION}`, "gitleaks");
  if (!existsSync(archive) || createHash("sha256").update(readFileSync(archive)).digest("hex") !== SHA256) {
    if (existsSync(archive)) rmSync(archive);
    const dir = createTempDir("trio-gitleaks-");
    try {
      const partial = join(dir, ARCHIVE);
      const result = spawnSync("curl", ["-fsSL", "--retry", "3", "--retry-delay", "2", "-o", partial, URL], {
        encoding: "utf8",
      });
      if (result.status !== 0) {
        throw new Error(`Fix: could not download ${URL}. ${result.stderr ?? ""}`);
      }
      assertSha256(partial, SHA256, `gitleaks ${VERSION}`);
      mkdirSync(cache, { recursive: true });
      copyFileSync(partial, archive);
    } finally {
      deleteTempDir(dir);
    }
  }
  if (!existsSync(binary)) {
    mkdirSync(dirname(binary), { recursive: true });
    const extracted = spawnSync("tar", ["-xzf", archive, "-C", dirname(binary)], { encoding: "utf8" });
    if (extracted.status !== 0 || !existsSync(binary)) {
      throw new Error(`Fix: could not unpack ${ARCHIVE}. ${extracted.stderr ?? ""}`);
    }
    chmodSync(binary, 0o755);
  }
  return binary;
}

export function secretProblems(root: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const patch = diffPatch(root, env);
  const binary = gitleaksBinary();
  const childEnv = { ...env };
  delete childEnv.GITLEAKS_CONFIG;
  delete childEnv.GITLEAKS_CONFIG_TOML;
  const result = spawnSync(binary, ["detect", "--pipe", "--redact", "--no-banner", "--exit-code", "1"], {
    input: patch,
    encoding: "utf8",
    env: childEnv,
  });
  if (result.status === 0) return [];
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
  if (result.status === 1) {
    return [
      `Fix: gitleaks found a secret in the pull request diff. Remove it. Configuration holds secret:// references only.\n${output}`,
    ];
  }
  return [`Fix: gitleaks exited ${result.status ?? "missing"}. The secrets check fails closed.\n${output}`];
}

if (isDirectRun(import.meta.url)) {
  try {
    const problems = secretProblems(repoRoot(import.meta.url));
    if (problems.length === 0) {
      console.log("secrets: ok");
    } else {
      for (const problem of problems) console.error(problem);
      process.exit(1);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "secrets check failed";
    console.error(message.startsWith("Fix:") ? message : `Fix: ${message}`);
    process.exit(1);
  }
}
