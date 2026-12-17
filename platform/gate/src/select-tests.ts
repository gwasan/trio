const fullPrefixes = ["platform/", "config/", "deploy/"];
const gateFiles = new Set([
  ".github/workflows/gate.yml",
  ".github/workflows/gate-reusable.yml",
  "package.json",
  "packages/cli/src/check.ts",
  "packages/cli/src/gate-steps.ts",
]);

function normalise(file: string): string {
  return file.replaceAll("\\", "/").replace(/^\.\//, "");
}

function teamOf(file: string, areas: "source" | "test"): string | undefined {
  const app = /^apps\/([a-z0-9-]+)\/(?:api|web)\//.exec(file)?.[1];
  if (app !== undefined) return app;
  if (areas === "source") return /^specs\/([a-z0-9-]+)\//.exec(file)?.[1];
  return undefined;
}

/**
 * Platform tests always run. A diff that touches platform/, config/, deploy/,
 * or the gate also runs every team test. Any other diff runs the tests of the
 * teams it touches. An empty diff runs every test.
 */
export function selectNodeTests(all: readonly string[], changed: readonly string[]): string[] {
  const files = [...all].map(normalise).sort();
  const diff = changed.map(normalise);
  const everything =
    diff.length === 0 ||
    diff.some((file) => fullPrefixes.some((prefix) => file.startsWith(prefix)) || gateFiles.has(file));
  if (everything) return files;
  const teams = new Set<string>();
  for (const file of diff) {
    const team = teamOf(file, "source");
    if (team !== undefined) teams.add(team);
  }
  return files.filter((file) => {
    if (file.startsWith("platform/")) return true;
    const team = teamOf(file, "test");
    return team !== undefined && teams.has(team);
  });
}
