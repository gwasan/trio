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
 * The packed gate lists @trio/runtime as a peer whose spec is the tarball URL.
 * pnpm 10.33.4 compares that URL with the installed version and warns that the
 * peer is unmet. allowedVersions names that version, so the installed tarball
 * satisfies the peer. A missing package, or any other version, still warns.
 * The spec stays a URL. A semver peer makes pnpm 10 fetch @trio/runtime from
 * the npm registry, and that package is not published. pnpm 12 rejects the URL
 * as a dependency, which is why it is a peer.
 */
export function releaseWorkspaceYaml(version: string): string {
  return [
    "overrides:",
    `  "${RUNTIME_PACKAGE}": "${runtimeReleaseUrl(version)}"`,
    "peerDependencyRules:",
    "  allowedVersions:",
    `    "${RUNTIME_PACKAGE}": "${version}"`,
    "allowBuilds:",
    ...runtimeBuildAllows.map((line) => `  ${line}`),
    "",
  ].join("\n");
}
