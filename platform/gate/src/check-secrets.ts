import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { isDirectRun } from "./is-main.ts";
import { diffPatch } from "./pr-diff.ts";
import { repoRoot } from "./repo-root.ts";
import { loadRunnerToolchain } from "./runner-toolchain-load.ts";
import { createTempDir, deleteTempDir } from "./temp-dir.ts";

function toolchainRoot(): string {
  try {
    return repoRoot(import.meta.url);
  } catch {
    return process.cwd();
  }
}

const secretsToolchain = loadRunnerToolchain(toolchainRoot());

export const GITLEAKS_VERSION = secretsToolchain.gitleaks.version;
const VERSION = GITLEAKS_VERSION;
const ARCHIVE = secretsToolchain.gitleaks.asset;
const URL = `https://github.com/gitleaks/gitleaks/releases/download/v${VERSION}/${ARCHIVE}`;
export const GITLEAKS_SHA256 = secretsToolchain.gitleaks.sha256;
const SHA256 = GITLEAKS_SHA256;

const ALLOWED_FINDINGS: ReadonlySet<string> = new Set([
  "platform/workspace/tests/fixtures/builder-replays/sixth-094cc77.patch:generic-api-key:114",
]);

export function assertSha256(file: string, expected: string, label: string): void {
  const hash = createHash("sha256").update(readFileSync(file)).digest("hex");
  if (hash !== expected) {
    throw new Error(`Fix: ${label} checksum mismatch. Expected ${expected}, got ${hash}. Refusing to run it.`);
  }
}

export function gitleaksBinary(): string {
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

function addedLineAt(patch: string, target: number): string | undefined {
  let file = "";
  let line = 0;
  let removed = 0;
  let added = 0;
  for (const [index, text] of patch.split("\n").entries()) {
    const found = index + 1 === target;
    if (removed > 0 || added > 0) {
      if (text.startsWith("+")) {
        if (found) return `${file}:${line}`;
        line += 1;
        added -= 1;
      } else if (text.startsWith("-")) {
        removed -= 1;
      } else if (!text.startsWith("\\")) {
        line += 1;
        added -= 1;
        removed -= 1;
      }
    } else if (text.startsWith("diff --git ")) {
      file = "";
    } else if (text.startsWith("+++ b/")) {
      file = text.slice("+++ b/".length);
    } else {
      const hunk = text.match(/^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
      if (hunk !== null) {
        removed = Number(hunk[1] ?? "1");
        line = Number(hunk[2]);
        added = Number(hunk[3] ?? "1");
      }
    }
    if (found) return undefined;
  }
  return undefined;
}

function findingFingerprints(report: string, patch: string): string[] {
  const findings = JSON.parse(report) as Array<{ RuleID: string; StartLine: number }>;
  return findings.map((finding) => {
    const place = addedLineAt(patch, finding.StartLine);
    if (place === undefined) return `diff line ${finding.StartLine}:${finding.RuleID}`;
    const split = place.lastIndexOf(":");
    return `${place.slice(0, split)}:${finding.RuleID}${place.slice(split)}`;
  });
}

export function secretProblems(root: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const patch = diffPatch(root, env);
  const binary = gitleaksBinary();
  const childEnv = { ...env };
  delete childEnv.GITLEAKS_CONFIG;
  delete childEnv.GITLEAKS_CONFIG_TOML;
  const args = ["detect", "--pipe", "--redact", "--no-banner", "--exit-code", "1", "--report-format", "json", "--report-path", "-"];
  const result = spawnSync(binary, args, {
    input: patch,
    encoding: "utf8",
    env: childEnv,
  });
  if (result.status === 0) return [];
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
  if (result.status === 1 && (result.stdout ?? "").trim().startsWith("[")) {
    const found = findingFingerprints(result.stdout, patch);
    const refused = found.filter((fingerprint) => !ALLOWED_FINDINGS.has(fingerprint));
    if (found.length > 0 && refused.length === 0) return [];
    return [
      `Fix: gitleaks found a secret in the pull request diff. Remove it. Configuration holds secret:// references only.\n${refused.join("\n")}`,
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
