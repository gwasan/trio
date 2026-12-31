import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

function gitDirectory(root: string): string | undefined {
  const marker = join(root, ".git");
  if (!existsSync(marker)) return undefined;
  if (statSync(marker).isDirectory()) return marker;
  const text = readFileSync(marker, "utf8").trim();
  const match = /^gitdir:\s*(.+)$/.exec(text);
  if (match === null || match[1] === undefined) return undefined;
  return isAbsolute(match[1]) ? match[1] : join(root, match[1]);
}

export function worktreeTreeHash(root: string): string {
  const gitDir = gitDirectory(root);
  if (gitDir === undefined) return "";
  const index = join(gitDir, "trio-gate-index");
  rmSync(index, { force: true });
  const env = { ...process.env, GIT_INDEX_FILE: index };
  const added = spawnSync("git", ["add", "-A", "--", "."], { cwd: root, env, encoding: "utf8" });
  if (added.status !== 0) {
    rmSync(index, { force: true });
    return "";
  }
  const tree = spawnSync("git", ["write-tree"], { cwd: root, env, encoding: "utf8" });
  rmSync(index, { force: true });
  return tree.status === 0 ? String(tree.stdout ?? "").trim() : "";
}

export function gateStampPath(root: string): string | undefined {
  const gitDir = gitDirectory(root);
  return gitDir === undefined ? undefined : join(gitDir, "trio-gate-pass");
}

export function readGateStamp(root: string): string {
  const path = gateStampPath(root);
  if (path === undefined || !existsSync(path)) return "";
  return readFileSync(path, "utf8").trim();
}

export function writeGateStamp(root: string, hash: string): void {
  const path = gateStampPath(root);
  if (path === undefined || hash === "") return;
  writeFileSync(path, hash + "\n");
}

export const DELIVERY_STAMP_REFUSAL =
  "Delivery refused: this tree has no passing pnpm run gate stamp. Run pnpm run gate on the exact tree you are finishing, fix every failure it reports, and run it again until it passes. Delivery requires a passing pnpm run gate.";

export function deliveryStampProblem(root: string): string | undefined {
  const current = worktreeTreeHash(root);
  const stamped = readGateStamp(root);
  if (current !== "" && stamped !== "" && current === stamped) return undefined;
  return DELIVERY_STAMP_REFUSAL;
}
