import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const tracked = new Set();
export function createTempDir(prefix) {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tracked.add(dir);
    return dir;
}
export function deleteTempDir(dir) {
    rmSync(dir, { recursive: true, force: true });
    tracked.delete(dir);
}
export function deleteTrackedTempDirs() {
    for (const dir of [...tracked])
        deleteTempDir(dir);
}
process.on("exit", deleteTrackedTempDirs);
