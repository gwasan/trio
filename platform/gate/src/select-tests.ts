const gateFiles = new Set([
  ".github/workflows/gate.yml",
  ".github/workflows/gate-reusable.yml",
  "package.json",
  "packages/cli/src/check.ts",
  "packages/cli/src/gate-steps.ts",
]);
const buildInputFiles = new Set(["pnpm-lock.yaml", "pnpm-workspace.yaml", "tsconfig.json"]);

const fullReasons: readonly { readonly test: (file: string) => boolean; readonly reason: string }[] = [
  { test: (file) => file.startsWith("platform/"), reason: "a change under platform/ runs every test" },
  { test: (file) => file.startsWith("config/"), reason: "a change under config/ runs every test" },
  { test: (file) => file.startsWith("deploy/"), reason: "a change under deploy/ runs every test" },
  { test: (file) => file.startsWith("packages/"), reason: "a change under packages/ runs every test" },
  { test: (file) => file.startsWith("scripts/"), reason: "a change under scripts/ runs every test" },
  { test: (file) => file.startsWith("migrations/"), reason: "a change under migrations/ runs every test" },
  { test: (file) => file.startsWith("spikes/"), reason: "a change under spikes/ runs every test" },
  { test: (file) => file.startsWith("template/"), reason: "a change under template/ runs every test" },
  { test: (file) => buildInputFiles.has(file), reason: "a build input change runs every test" },
  { test: (file) => gateFiles.has(file), reason: "a gate file change runs every test" },
];

export type TestSelection = {
  readonly files: readonly string[];
  readonly reason: string;
};

function normalise(file: string): string {
  return file.replaceAll("\\", "/").replace(/^\.\//, "");
}

function teamOf(file: string, areas: "source" | "test"): string | undefined {
  const app = /^apps\/([a-z0-9-]+)\/(?:api|web)\//.exec(file)?.[1];
  if (app !== undefined) return app;
  if (areas === "source") return /^specs\/([a-z0-9-]+)\//.exec(file)?.[1];
  return undefined;
}

function fullSetReason(diff: readonly string[]): string | undefined {
  if (diff.length === 0) return "the diff is empty, so every test runs";
  for (const item of fullReasons) {
    if (diff.some(item.test)) return item.reason;
  }
  return undefined;
}

function partialReason(diff: readonly string[], teams: ReadonlySet<string>, known: ReadonlySet<string>): string {
  const names = [...teams].sort();
  const extra = diff.filter((file) => {
    if (!known.has(file) || file.startsWith("platform/")) return false;
    const team = teamOf(file, "test");
    return team === undefined || !teams.has(team);
  });
  const parts = ["platform tests"];
  if (names.length === 1) parts.push(`the ${names[0]} team`);
  else if (names.length > 1) parts.push(`teams ${names.join(", ")}`);
  if (extra.length === 1) parts.push("1 changed test file");
  else if (extra.length > 1) parts.push(`${extra.length} changed test files`);
  if (parts.length === 1) return "platform tests only";
  if (parts.length === 2) return `${parts[0]} and ${parts[1]}`;
  return `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

/**
 * Platform tests always run. A diff that touches platform/, config/, deploy/,
 * packages/, scripts/, or any other build input runs every test. Any other
 * diff runs the tests of the teams it touches, and always runs a test file
 * the diff adds or changes. An empty diff runs every test.
 */
export function explainNodeTests(all: readonly string[], changed: readonly string[]): TestSelection {
  const files = [...new Set(all.map(normalise))].sort();
  const known = new Set(files);
  const diff = changed.map(normalise);
  const reason = fullSetReason(diff);
  if (reason !== undefined) return { files, reason };
  const teams = new Set<string>();
  for (const file of diff) {
    const team = teamOf(file, "source");
    if (team !== undefined) teams.add(team);
  }
  const picked = new Set<string>();
  for (const file of files) {
    if (file.startsWith("platform/")) {
      picked.add(file);
      continue;
    }
    const team = teamOf(file, "test");
    if (team !== undefined && teams.has(team)) picked.add(file);
  }
  for (const file of diff) {
    if (known.has(file)) picked.add(file);
  }
  return { files: [...picked].sort(), reason: partialReason(diff, teams, known) };
}

export function formatTestSelection(selection: TestSelection): string {
  return `selected ${selection.files.length} test files: ${selection.reason}\n`;
}

export function selectNodeTests(all: readonly string[], changed: readonly string[]): string[] {
  return [...explainNodeTests(all, changed).files];
}
