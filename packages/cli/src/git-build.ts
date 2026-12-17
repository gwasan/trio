import { spawnSync } from "node:child_process";

/** pnpm 10.33.4 approves a git dependency's prepare script by package name. */
export const PNPM_10_VERSION = "10.33.4";

/**
 * pnpm 12 approves any commit from this repository, including a github: tarball
 * downloaded from codeload.github.com. pnpm 10.33.4 rejects this key.
 */
export const TRIO_GIT_URL = "https://github.com/gwasan/trio.git";
export const TRIO_GIT_BUILD_KEY = `trio@git+${TRIO_GIT_URL}`;

export const PNPM_REQUIREMENT = "pnpm 10.33.4 or pnpm 12.x";

export type GitFetch = "clone" | "tarball";
export type SupportedPnpm = "10.33.4" | "12";

export function supportedPnpm(version: string): SupportedPnpm | undefined {
  if (version === PNPM_10_VERSION) return "10.33.4";
  if (/^12\.\d+\.\d+$/.test(version)) return "12";
  return undefined;
}

export function unsupportedPnpmMessage(version: string): string {
  return `Fix: trio needs ${PNPM_REQUIREMENT}. This pnpm is ${version}.`;
}

export function missingPnpmMessage(): string {
  return `Fix: trio needs ${PNPM_REQUIREMENT}. pnpm was not found.`;
}

export function pnpmVersion(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const result = spawnSync("pnpm", ["-v"], { encoding: "utf8", env });
  if (result.status !== 0) return undefined;
  const version = (result.stdout ?? "").trim();
  return version === "" ? undefined : version;
}

/** allowBuilds entries that let this pnpm run trio's prepare script. esbuild ships an install script. */
export function allowBuildsMap(version: string): Readonly<Record<string, boolean>> | undefined {
  const kind = supportedPnpm(version);
  if (kind === "10.33.4") return { trio: true, esbuild: true };
  if (kind === "12") return { [TRIO_GIT_BUILD_KEY]: true, esbuild: true };
  return undefined;
}

export function allowBuildsYaml(version: string): string | undefined {
  const map = allowBuildsMap(version);
  if (map === undefined) return undefined;
  const lines = ["allowBuilds:"];
  for (const [key, value] of Object.entries(map)) {
    const rendered = key.includes("@") ? `"${key}"` : key;
    lines.push(`  ${rendered}: ${String(value)}`);
  }
  return `${lines.join("\n")}\n`;
}

export function gitDepPath(commit: string, form: GitFetch): string {
  if (form === "clone") return `${TRIO_GIT_BUILD_KEY}#${commit}`;
  return `trio@https://codeload.github.com/gwasan/trio/tar.gz/${commit}`;
}

function pnpm10RejectsKey(key: string): boolean {
  const at = key.indexOf("@");
  if (at === -1) return false;
  return /^\d+\.\d+\.\d+$/.test(key.slice(at + 1)) === false;
}

/**
 * Whether this allowBuilds map lets the given pnpm run prepare for a git-hosted trio.
 * A package name approves that prepare on pnpm 10.33.4. On pnpm 12 a package name
 * never approves a git or tarball artifact; the repository URL key does, for every commit.
 * pnpm 10.33.4 rejects the URL key before the install starts.
 */
export function gitPrepareAllowed(
  allowBuilds: Readonly<Record<string, boolean>>,
  pnpmVersionText: string,
  depPath: string,
): boolean {
  const commit = /^trio@git\+https:\/\/github\.com\/gwasan\/trio\.git#([0-9a-f]{40})$/.exec(depPath)?.[1]
    ?? /^trio@https:\/\/codeload\.github\.com\/gwasan\/trio\/tar\.gz\/([0-9a-f]{40})$/.exec(depPath)?.[1];
  if (commit === undefined) return false;
  if (allowBuilds.trio === false) return false;
  const kind = supportedPnpm(pnpmVersionText);
  if (kind === "10.33.4") {
    if (Object.keys(allowBuilds).some(pnpm10RejectsKey)) return false;
    return allowBuilds.trio === true;
  }
  if (kind === "12") {
    if (allowBuilds[TRIO_GIT_BUILD_KEY] === true) return true;
    if (allowBuilds[`${TRIO_GIT_BUILD_KEY}#${commit}`] === true) return true;
    return allowBuilds[depPath] === true;
  }
  return false;
}

function stripAllowBuilds(text: string): string {
  const out: string[] = [];
  let skipping = false;
  for (const line of text.split("\n")) {
    if (!skipping && line === "allowBuilds:") {
      skipping = true;
      continue;
    }
    if (skipping) {
      if (line === "" || line.startsWith(" ") || line.startsWith("\t")) continue;
      skipping = false;
    }
    out.push(line);
  }
  return out.join("\n").replace(/\s*$/, "");
}

/** Replace the root allowBuilds block with the one this pnpm version can run. */
export function applyAllowBuilds(text: string, version: string): string {
  const block = allowBuildsYaml(version);
  if (block === undefined) throw new Error(unsupportedPnpmMessage(version));
  const stripped = stripAllowBuilds(text);
  if (stripped === "") return block;
  return `${stripped}\n${block}`;
}

export function pinPackageManager(text: string, version: string): string {
  const pin = `"packageManager": "pnpm@${version}"`;
  if (text.includes('"packageManager":')) return text.replace(/"packageManager": "pnpm@[^"]+"/, pin);
  return text.replace("{\n", `{\n  ${pin},\n`);
}
