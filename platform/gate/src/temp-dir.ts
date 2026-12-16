import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tracked = new Set<string>();

export function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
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
