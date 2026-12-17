import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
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
  rmSync(dir, { recursive: true, force: true });
  tracked.delete(dir);
}

export function deleteTrackedTempDirs(): void {
  for (const dir of [...tracked]) deleteTempDir(dir);
}

process.on("exit", deleteTrackedTempDirs);
