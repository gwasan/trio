/** The spike depends on this package through a relative file path. The published tarball is that package. */
const RUNTIME_PACKAGE = "@trio/runtime";

export function runtimeReleaseUrl(version: string): string {
  return `https://github.com/gwasan/trio/releases/download/v${version}/trio-runtime-${version}.tgz`;
}

export function publishedRuntimeDependencies(
  dependencies: Readonly<Record<string, string>>,
): Record<string, string> {
  const published: Record<string, string> = {};
  for (const [name, spec] of Object.entries(dependencies)) {
    if (name === RUNTIME_PACKAGE) continue;
    published[name] = spec;
  }
  return published;
}

/**
 * Install scripts in the runtime dependency tree. pnpm 12 refuses them unless
 * the consumer names each package. pnpm 10.33.4 accepts the same keys.
 * ssh2's optional native crypto binding falls back to JavaScript, so its
 * build and the cpu-features module it would compile stay off.
 */
export const runtimeBuildAllows = [
  "esbuild: true",
  '"@google/genai": true',
  "cpu-features: false",
  "protobufjs: true",
  "ssh2: false",
] as const;

/**
 * Workspace for a release-tarball install.
 * The packed `trio` package has no prepare script, so a `trio` build
 * permission matches nothing and pnpm warns. ssh2 and cpu-features are
 * optional native builds; leaving both false skips node-gyp.
 * pnpm 12 blocks the runtime tarball URL when it is a nested dependency.
 * blockExoticSubdeps turns that check off for this override.
 */
export function releaseWorkspaceYaml(version: string): string {
  return [
    "blockExoticSubdeps: false",
    "overrides:",
    `  "${RUNTIME_PACKAGE}": "${runtimeReleaseUrl(version)}"`,
    "allowBuilds:",
    ...runtimeBuildAllows.map((line) => `  ${line}`),
    "",
  ].join("\n");
}
