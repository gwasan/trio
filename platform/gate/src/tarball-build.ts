import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createTempDir } from "./temp-dir.ts";
import { runtimeBuildAllows } from "./runtime-pack.ts";

/**
 * The release-tarball allowBuilds from before issue 89.
 * `trio: true` matches a git prepare, not a packed tarball, so pnpm warns.
 * `cpu-features: true` runs node-gyp for an optional module.
 */
export function previousTarballAllows(): readonly string[] {
  return ["trio: true", ...runtimeBuildAllows.map((line) => (line === "cpu-features: false" ? "cpu-features: true" : line))];
}

function allowYaml(lines: readonly string[]): string {
  return `allowBuilds:\n${lines.map((line) => `  ${line}`).join("\n")}\n`;
}

type InstallResult = { readonly status: number; readonly output: string };

const cache = new Map<string, InstallResult>();
let pnpm12Bin: string | undefined;

function pnpm12(): string {
  if (pnpm12Bin !== undefined) return pnpm12Bin;
  const dir = join(tmpdir(), "trio-pnpm-12.29.0");
  const root = join(dir, "node_modules/pnpm");
  const binary = join(root, "pnpm");
  if (!existsSync(binary)) {
    execFileSync("npm", ["install", "--silent", "--prefix", dir, "pnpm@12.29.0"], { stdio: "pipe" });
  }
  pnpm12Bin = binary;
  return pnpm12Bin;
}

function install(lines: readonly string[]): InstallResult {
  const key = lines.join("\n");
  const seen = cache.get(key);
  if (seen !== undefined) return seen;
  const dir = createTempDir("trio-tarball-allow-");
  writeFileSync(join(dir, "pnpm-workspace.yaml"), allowYaml(lines));
  writeFileSync(
    join(dir, "package.json"),
    `${JSON.stringify({ name: "app", private: true, dependencies: { ssh2: "1.17.0" } })}\n`,
  );
  const installed = spawnSync(pnpm12(), ["install"], {
    cwd: dir,
    encoding: "utf8",
    timeout: 180_000,
    maxBuffer: 20 * 1024 * 1024,
  });
  const value = {
    status: installed.status ?? 1,
    output: `${installed.stdout ?? ""}\n${installed.stderr ?? ""}`,
  };
  cache.set(key, value);
  return value;
}

function unmatchedPackages(output: string): string[] {
  const match = /matched no dependency: ([^\n]+)/.exec(output);
  if (match?.[1] === undefined) return [];
  return match[1].split(",").map((part) => part.trim().replace(/\.+$/, ""));
}

function builtCpuFeatures(output: string): boolean {
  return output.includes("cpu-features install:") || /side-effects cache:.*cpu-features@/.test(output);
}

/** pnpm printed a failure-shaped line for the tarball install this issue reported. */
export function tarballInstallNoise(output: string): boolean {
  return (
    unmatchedPackages(output).includes("trio") ||
    builtCpuFeatures(output) ||
    output.includes("gyp ERR") ||
    output.includes("ERR_PNPM_IGNORED_BUILDS")
  );
}

/** The current release allowBuilds installs ssh2 without those lines. */
export function currentTarballInstallIsQuiet(): boolean {
  const result = install(runtimeBuildAllows);
  return result.status === 0 && !tarballInstallNoise(result.output);
}

/** The previous allowBuilds still produces one of those lines. */
export function previousTarballInstallIsQuiet(): boolean {
  const result = install(previousTarballAllows());
  return result.status === 0 && !tarballInstallNoise(result.output);
}
