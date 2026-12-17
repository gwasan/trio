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

/** A url, tarball, or git spec. pnpm 11+ rejects these on a subdependency. */
function exoticSpec(spec: string): boolean {
  return (
    spec.startsWith("https:") ||
    spec.startsWith("http:") ||
    spec.startsWith("git+") ||
    spec.startsWith("git:") ||
    spec.startsWith("github:") ||
    spec.startsWith("file:") ||
    spec.startsWith("link:") ||
    spec.endsWith(".tgz")
  );
}

/**
 * Another @trio package addressed by a tarball URL is a peer.
 * The app lists that tarball as its own dependency, which pnpm still allows.
 */
export function peerExoticTrioDependencies(dependencies: Readonly<Record<string, string>>): {
  readonly dependencies: Record<string, string>;
  readonly peerDependencies: Record<string, string>;
} {
  const kept: Record<string, string> = {};
  const peers: Record<string, string> = {};
  for (const [name, spec] of Object.entries(dependencies)) {
    if (name.startsWith("@trio/") && exoticSpec(spec)) peers[name] = spec;
    else kept[name] = spec;
  }
  return { dependencies: kept, peerDependencies: peers };
}

/**
 * Install scripts in the runtime dependency tree. pnpm 12 refuses them unless
 * the consumer names each package. pnpm 10.33.4 accepts the same keys.
 */
export const runtimeBuildAllows = [
  "esbuild: true",
  '"@google/genai": true',
  "cpu-features: true",
  "protobufjs: true",
  "ssh2: true",
] as const;

/** pnpm 10 and pnpm 12 both read overrides from pnpm-workspace.yaml. */
export function releaseWorkspaceYaml(version: string): string {
  return [
    "overrides:",
    `  "${RUNTIME_PACKAGE}": "${runtimeReleaseUrl(version)}"`,
    "allowBuilds:",
    "  trio: true",
    ...runtimeBuildAllows.map((line) => `  ${line}`),
    "",
  ].join("\n");
}
