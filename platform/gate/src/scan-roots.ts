import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** Directories and files a framework build writes. Team scans do not read them. */
const BUILD_OUTPUT = new Set([".next", "dist", "out", "next-env.d.ts"]);

export function isBuildOutput(name: string): boolean {
  return BUILD_OUTPUT.has(name);
}

/** Team source roots from config/scan-roots.txt. The timer CLI reads the same file. */
export function readScanRoots(root: string): string[] {
  const file = join(root, "config/scan-roots.txt");
  if (!existsSync(file)) return ["apps"];
  return readFileSync(file, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));
}
