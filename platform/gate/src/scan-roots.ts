import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** Team source roots from config/scan-roots.txt. The timer CLI reads the same file. */
export function readScanRoots(root: string): string[] {
  const file = join(root, "config/scan-roots.txt");
  if (!existsSync(file)) return ["apis", "screens"];
  return readFileSync(file, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));
}
