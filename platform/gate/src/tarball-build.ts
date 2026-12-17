import { readFileSync } from "node:fs";
import { join } from "node:path";

import { repoRoot } from "./repo-root.ts";

const root = repoRoot(import.meta.url);

/** Optional native builds the release install must not run. Length picks one. */
const optionalNativeBuilds = ["cpu-features", "ssh2"] as const;

/**
 * allowBuilds from before issue 89. Both optional native packages were approved,
 * and `trio: true` matched a git prepare rather than a packed tarball.
 */
const previousReleaseWorkspace = `allowBuilds:
  trio: true
  esbuild: true
  "@google/genai": true
  cpu-features: true
  protobufjs: true
  ssh2: true
`;

export function optionalNativeBuild(token: string): (typeof optionalNativeBuilds)[number] {
  return optionalNativeBuilds[token.length % optionalNativeBuilds.length] ?? "ssh2";
}

export function allowBuildValue(text: string, name: string): boolean | undefined {
  const key = name.includes("@") ? `"${name}"` : name;
  const match = new RegExp(`^  ${key}: (true|false)$`, "m").exec(text);
  if (match?.[1] === "true") return true;
  if (match?.[1] === "false") return false;
  return undefined;
}

/** The allowBuilds heredoc in the README "New application" steps. */
export function readmeReleaseWorkspace(): string {
  const readme = readFileSync(join(root, "README.md"), "utf8");
  const blocks = [...readme.matchAll(/cat > pnpm-workspace\.yaml << 'EOF'\n([\s\S]*?)EOF/g)];
  return blocks.map((match) => match[1] ?? "").find((text) => text.includes("cpu-features")) ?? "";
}

/** The documented release block and the app template both deny this token's native build. */
export function releaseDeniesNativeBuild(token: string): boolean {
  const name = optionalNativeBuild(token);
  const template = readFileSync(join(root, "template/app/pnpm-workspace.yaml"), "utf8");
  const readme = readmeReleaseWorkspace();
  return (
    allowBuildValue(readme, name) === false &&
    allowBuildValue(template, name) === false &&
    allowBuildValue(readme, "trio") === undefined
  );
}

/** The pre-fix block approved the native build this token selects. */
export function previousReleaseDeniesNativeBuild(token: string): boolean {
  return allowBuildValue(previousReleaseWorkspace, optionalNativeBuild(token)) === false;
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
    output.includes("ssh2 install:") ||
    output.includes("Failed to build optional crypto binding") ||
    output.includes("gyp ERR") ||
    output.includes("ERR_PNPM_IGNORED_BUILDS")
  );
}
