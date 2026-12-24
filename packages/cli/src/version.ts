import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { parseSemver } from "./semver.ts";

export function trioRootFrom(start: string): string {
  let dir = start.startsWith("file:") ? dirname(fileURLToPath(start)) : start;
  for (let hop = 0; hop < 16; hop += 1) {
    const pkgPath = join(dir, "package.json");
    if (existsSync(pkgPath)) {
      const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as { name?: string };
      const framework = existsSync(join(dir, "platform/gate/src/teams.ts")) || existsSync(join(dir, "platform/tsconfig/base.json"));
      if (parsed.name === "trio" && framework) return dir;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error("Fix: the trio package root was not found. Install trio from the GitHub release or github:gwasan/trio.");
}

/** Packed installs ship compiled files under dist/. A source checkout can run the TypeScript. */
export function trioExecArgs(root: string, compiled: string, source: string): string[] {
  const built = join(root, compiled);
  if (existsSync(built)) return [built];
  return ["--experimental-strip-types", join(root, source)];
}

export function trioVersion(root: string): string {
  const parsed = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version?: string };
  if (typeof parsed.version !== "string" || parseSemver(parsed.version) === undefined) {
    throw new Error("Fix: package.json version must be semver X.Y.Z.");
  }
  return parsed.version;
}
