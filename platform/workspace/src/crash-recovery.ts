import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { openTeamStore } from "../../team-store/src/index.ts";

export const CRASH_RECOVERY_MESSAGE =
  "Crash recovery: the portal restarted while this task was still building, so the build was interrupted and marked qa-failed. Start the task again.";

function git(cwd: string, args: readonly string[]): { ok: boolean; out: string } {
  const ran = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  return { ok: ran.status === 0, out: String(ran.stdout ?? "").trim() };
}

function resetCheckoutToMain(checkout: string): boolean {
  if (!existsSync(join(checkout, ".git"))) return false;
  if (!git(checkout, ["rev-parse", "--verify", "--quiet", "refs/heads/main"]).ok) return false;
  const branch = git(checkout, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const dirty = git(checkout, ["status", "--porcelain"]);
  const onTrioBranch = branch.ok && branch.out.startsWith("trio/");
  const hasChanges = dirty.ok && dirty.out !== "";
  if (!onTrioBranch && !hasChanges) return false;
  if (!git(checkout, ["checkout", "-q", "-f", "main"]).ok) return false;
  git(checkout, ["reset", "-q", "--hard", "main"]);
  git(checkout, ["clean", "-q", "-fd"]);
  return true;
}

function recoverTeamTasks(dataDir: string, team: string): number {
  let recovered = 0;
  try {
    const store = openTeamStore({ team, dataDir });
    try {
      for (const task of store.listTasks()) {
        if (task.status !== "building") continue;
        store.upsertTask({
          id: task.id,
          title: task.title,
          status: "qa-failed",
          ...(task.issueUrl === undefined ? {} : { issueUrl: task.issueUrl }),
          ...(task.pullUrl === undefined ? {} : { pullUrl: task.pullUrl }),
          qaVerdict: "fail",
          qaEvidence: CRASH_RECOVERY_MESSAGE,
        });
        recovered += 1;
      }
    } finally {
      store.close();
    }
  } catch {
    return recovered;
  }
  return recovered;
}

export function recoverInterruptedBuilds(dataDir: string): { tasks: number; checkouts: number } {
  const teamsDir = join(dataDir, "teams");
  const result = { tasks: 0, checkouts: 0 };
  if (!existsSync(teamsDir)) return result;
  for (const entry of readdirSync(teamsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const teamDir = join(teamsDir, entry.name);
    if (existsSync(join(teamDir, "state.db"))) result.tasks += recoverTeamTasks(dataDir, entry.name);
    const checkoutRoot = join(teamDir, "checkout");
    if (!existsSync(checkoutRoot)) continue;
    for (const checkout of readdirSync(checkoutRoot, { withFileTypes: true })) {
      if (!checkout.isDirectory()) continue;
      if (resetCheckoutToMain(join(checkoutRoot, checkout.name))) result.checkouts += 1;
    }
  }
  return result;
}
