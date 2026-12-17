import { mkdirSync, mkdtempSync, readdirSync, readlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tracked = new Set<string>();

export function createTempDir(prefix: string): string {
  return track(mkdtempSync(join(tmpdir(), prefix)));
}

/** A unique directory under parent, so a module copied there can resolve this repo's packages. */
export function createTempDirIn(parent: string, prefix: string): string {
  mkdirSync(parent, { recursive: true });
  return track(mkdtempSync(join(parent, prefix)));
}

function track(dir: string): string {
  tracked.add(dir);
  return dir;
}

export function deleteTempDir(dir: string): void {
  // A dev server or Turbo daemon can create a file while this directory is being
  // removed. rmdir then throws ENOTEMPTY, which hides the test failure. Stop
  // those writers first, and retry the remove when one last file still lands.
  stopWriters(dir);
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  tracked.delete(dir);
}

function stopWriters(dir: string): void {
  let entries: string[];
  try {
    entries = readdirSync("/proc");
  } catch {
    return;
  }
  const root = `${dir}/`;
  for (const entry of entries) {
    if (!/^[0-9]+$/.test(entry)) continue;
    let cwd = "";
    try {
      cwd = readlinkSync(join("/proc", entry, "cwd"));
    } catch {
      continue;
    }
    if (cwd !== dir && !cwd.startsWith(root)) continue;
    try {
      process.kill(Number(entry), "SIGKILL");
    } catch {
      // The process already exited.
    }
  }
}

export function deleteTrackedTempDirs(): void {
  for (const dir of [...tracked]) deleteTempDir(dir);
}

process.on("exit", deleteTrackedTempDirs);
