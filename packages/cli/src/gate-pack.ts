import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";

import { trioVersion } from "./version.ts";

export const GATE_PACK_ENV = "TRIO_GATE_PACK";

const githubPin = /^github:gwasan\/trio#/;

let packed: { readonly root: string; readonly spec: string; readonly version: string } | undefined;

export function gatePackEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[GATE_PACK_ENV] === "1";
}

/** The framework checkout, not a copy installed under node_modules. */
export function sourceCheckout(root: string): boolean {
  return existsSync(join(root, "packages/cli/src/add-team.ts")) && !root.split(sep).includes("node_modules");
}

function packRoot(root: string, dir: string): ReturnType<typeof spawnSync> {
  return spawnSync("pnpm", ["pack", "--pack-destination", dir], {
    cwd: root,
    encoding: "utf8",
    timeout: 180_000,
    maxBuffer: 20 * 1024 * 1024,
  });
}

export function commitTarballSpec(root: string): string {
  if (packed?.root === root && existsSync(packed.spec.slice("file:".length))) return packed.spec;
  const dir = mkdtempSync(join(tmpdir(), "trio-commit-pack-"));
  let result = packRoot(root, dir);
  if (result.status !== 0) result = packRoot(root, dir);
  if (result.status !== 0) {
    const output = `${result.stdout ?? ""}${result.stderr ?? ""}${result.error?.message ?? ""}`.trim();
    throw new Error(output === "" ? "pnpm pack failed." : output);
  }
  const name = readdirSync(dir).find((entry) => entry.endsWith(".tgz"));
  if (name === undefined) throw new Error("pnpm pack did not write a tarball.");
  const spec = `file:${join(dir, name)}`;
  const version = tarballPackageVersion(spec);
  packed = { root, spec, version };
  return spec;
}

export function tarballPackageVersion(spec: string): string {
  if (packed?.spec === spec) return packed.version;
  const file = spec.startsWith("file:") ? spec.slice("file:".length) : spec;
  const text = execFileSync("tar", ["-xOzf", file, "package/package.json"], { encoding: "utf8" });
  return (JSON.parse(text) as { version: string }).version;
}

/** The dependency `trio new` writes. The gate packs this commit. A user app pins the github tag. */
export function resolvedTrioPin(version: string, env: NodeJS.ProcessEnv, root: string): string {
  if (gatePackEnabled(env) && sourceCheckout(root)) return commitTarballSpec(root);
  return `github:gwasan/trio#v${version}`;
}

function gateEnv(): NodeJS.ProcessEnv {
  return { ...process.env, [GATE_PACK_ENV]: "1" };
}

function userEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env[GATE_PACK_ENV];
  return env;
}

/**
 * An app that asked for an unpublished tag is pointed at this commit's tarball.
 * `version` is the tag a bump would have asked GitHub for.
 */
export function unpublishedTagResolvesToCommit(version: string, root: string): boolean {
  if (!/^\d+\.\d+\.\d+$/.test(version)) return false;
  const spec = resolvedTrioPin(version, gateEnv(), root);
  if (!spec.startsWith("file:")) return false;
  const file = spec.slice("file:".length);
  if (file === "" || !existsSync(file)) return false;
  if (spec.includes(`github:gwasan/trio#v${version}`)) return false;
  return tarballPackageVersion(spec) === trioVersion(root);
}

/** With the gate flag unset, `trio new` pins the github tag of this package version. */
export function userPinsGithubTag(version: string, root: string): boolean {
  if (!/^\d+\.\d+\.\d+$/.test(version)) return false;
  return resolvedTrioPin(version, userEnv(), root) === `github:gwasan/trio#v${version}`;
}

/** The pre-fix resolver: the gate still asked GitHub for the tag, which does not exist yet. */
export function unpublishedTagUsesGithub(version: string, root: string): boolean {
  return resolvedTrioPin(version, gateEnv(), root) === `github:gwasan/trio#v${version}`;
}

export function useCommitTarball(appDir: string, source: string): number {
  const pkgPath = join(appDir, "package.json");
  if (!existsSync(pkgPath)) return 0;
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { dependencies?: Record<string, string> };
  const current = pkg.dependencies?.trio;
  if (typeof current !== "string" || !githubPin.test(current)) return 0;
  let spec: string;
  try {
    spec = commitTarballSpec(source);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    console.error("Fix: pack trio from this commit before installing it.");
    return 1;
  }
  pkg.dependencies = { ...pkg.dependencies, trio: spec };
  writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);
  return 0;
}
