import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const fixtureDir = join(dirname(fileURLToPath(import.meta.url)), "../platform/workspace/tests/fixtures/builder-replays");
export type ReplayName = "first-f44f177" | "second-8f14ba2" | "fourth-8c914bb" | "sixth-094cc77";

export function command(cwd: string, name: string, args: string[], allowFailure = false): { status: number; out: string } {
  const result = spawnSync(name, args, { cwd, encoding: "utf8", timeout: 600000, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, TURBO_CONCURRENCY: "2", TURBO_UI: "false", COREPACK_ENABLE_DOWNLOAD_PROMPT: "0" } });
  const out = String(result.stdout ?? "") + String(result.stderr ?? "") + (result.error ? result.error.message : "");
  if (!allowFailure && result.status !== 0) throw new Error([name, ...args].join(" ") + " failed: " + String(result.status) + String.fromCharCode(10) + out.slice(-5000));
  return { status: result.status ?? 1, out };
}

export function cloneBaseline(baseline: string, revision = "HEAD"): string {
  const parent = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "trio-replay-"));
  const dir = join(parent, "repo");
  command(parent, "git", ["clone", "-q", baseline, dir]);
  command(dir, "git", ["checkout", "-q", "-B", "main", revision]);
  command(dir, "git", ["config", "user.name", "trio-replay"]);
  command(dir, "git", ["config", "user.email", "trio-replay@example.invalid"]);
  command(dir, "git", ["update-ref", "refs/remotes/origin/main", "HEAD"]);
  return dir;
}

export function applyReplay(dir: string, name: ReplayName, preservePreparedScaffold = false): string[] {
  const patch = join(fixtureDir, name + ".patch");
  const args = ["-c", "apply.whitespace=nowarn", "apply", "--3way", "--exclude=.trio/*", "--exclude=apps/truecontact-web/test-results/*"];
  if (name === "second-8f14ba2") args.push("--exclude=apps/truecontact-web/tests/home.journey.ts");
  const applied = command(dir, "git", [...args, patch], true);
  const conflicts = command(dir, "git", ["diff", "--name-only", "--diff-filter=U"]).out.split(String.fromCharCode(10)).filter(Boolean);
  if (applied.status !== 0 && conflicts.length === 0) throw new Error(applied.out);
  for (const file of conflicts) {
    if (preservePreparedScaffold && existsSync(join(dir, file))) {
      command(dir, "git", ["checkout", "HEAD", "--", file]);
    } else {
      command(dir, "git", ["checkout", "--theirs", "--", file]);
      command(dir, "git", ["add", "--", file]);
    }
  }
  if (name === "second-8f14ba2") {
    const renamed = "apps/truecontact-web/tests/home.spec.ts";
    rmSync(join(dir, renamed), { force: true });
    const report = join(dir, "apps/truecontact-web/playwright-report/index.html");
    mkdirSync(dirname(report), { recursive: true });
    cpSync(join(fixtureDir, "playwright-report.html"), report);
  }
  return conflicts;
}

export function linkInstalledDependencies(dir: string, installed: string): void {
  const entries = ["", "apps/truecontact-web", "apps/truecontact-api", "packages/ui", "packages/eslint-config", "packages/typescript-config", "packages/truecontact-contracts"];
  for (const entry of entries) {
    const from = join(installed, entry, "node_modules");
    const to = join(dir, entry, "node_modules");
    if (existsSync(from) && !existsSync(to) && existsSync(dirname(to))) symlinkSync(from, to);
  }
}

export function commitChanges(dir: string, message: string): string {
  command(dir, "git", ["add", "-A"]);
  command(dir, "git", ["commit", "-q", "--allow-empty", "-m", message]);
  return command(dir, "git", ["rev-parse", "HEAD"]).out.trim();
}

export function removeClone(dir: string): void {
  rmSync(dirname(dir), { recursive: true, force: true });
}

export function fixtureMetadata(name: ReplayName): { recordedFailures: string[] } {
  return JSON.parse(readFileSync(join(fixtureDir, name + ".json"), "utf8")) as { recordedFailures: string[] };
}
