// One step list for `pnpm gate` and `trio check` in this repository.
// An application runs the same modules for the checks that exist in an app.
// Scope runs after this list only when PR_NUMBER is a pull request number.

export type GateStep = {
  readonly name: string;
  readonly command: string;
  readonly args: readonly string[];
};

export const gateSteps: readonly GateStep[] = [
  { name: "lint", command: "pnpm", args: ["lint"] },
  {
    name: "automation",
    command: "node",
    args: ["--experimental-strip-types", "platform/gate/src/check-automation.ts"],
  },
  {
    name: "decisions",
    command: "node",
    args: ["--experimental-strip-types", "platform/gate/src/check-decisions.ts"],
  },
  {
    name: "attribution",
    command: "node",
    args: ["--experimental-strip-types", "platform/gate/src/check-attribution.ts"],
  },
  {
    name: "agent-runs",
    command: "node",
    args: ["--experimental-strip-types", "platform/gate/src/check-agent-runs.ts"],
  },
  { name: "imports", command: "node", args: ["--experimental-strip-types", "platform/gate/src/check-dynamic.ts"] },
  { name: "typecheck", command: "pnpm", args: ["typecheck"] },
  { name: "boundaries", command: "pnpm", args: ["boundaries"] },
  {
    name: "runner-toolchain",
    command: "node",
    args: ["--experimental-strip-types", "platform/gate/src/check-runner-toolchain.ts"],
  },
  { name: "tests", command: "pnpm", args: ["test"] },
  {
    name: "runner-toolchain-ci",
    command: "node",
    args: ["--experimental-strip-types", "platform/gate/src/check-runner-toolchain-ci.ts"],
  },
  {
    name: "test-shards",
    command: "node",
    args: ["--experimental-strip-types", "platform/gate/src/check-test-shards.ts"],
  },
  {
    name: "counterexamples",
    command: "node",
    args: ["--experimental-strip-types", "platform/gate/src/check-counterexamples.ts"],
  },
  { name: "secrets", command: "pnpm", args: ["config:check"] },
  { name: "openapi", command: "pnpm", args: ["openapi:check"] },
  { name: "ownership", command: "pnpm", args: ["ownership"] },
  { name: "evidence", command: "pnpm", args: ["evidence"] },
  { name: "acceptance", command: "pnpm", args: ["acceptance"] },
  { name: "named-evidence", command: "pnpm", args: ["evidence:named"] },
  { name: "gitleaks", command: "pnpm", args: ["secrets"] },
  { name: "timers", command: "pnpm", args: ["test:timers"] },
  { name: "spike", command: "pnpm", args: ["test:spike"] },
  { name: "smoke", command: "pnpm", args: ["test:smoke"] },
  {
    name: "browser-evidence",
    command: "node",
    args: ["--experimental-strip-types", "platform/gate/src/check-browser.ts"],
  },
  {
    name: "specs",
    command: "node",
    args: ["--experimental-strip-types", "platform/gate/src/check-spec.ts"],
  },
  { name: "aws", command: "bash", args: ["deploy/aws/check.sh"] },
  { name: "helm", command: "bash", args: ["deploy/helm/check.sh"] },
  {
    name: "images",
    command: "node",
    args: ["--experimental-strip-types", "platform/gate/src/check-images.ts"],
  },
  { name: "compose", command: "bash", args: ["deploy/compose-check.sh"] },
  {
    name: "work-item",
    command: "node",
    args: ["--experimental-strip-types", "platform/gate/src/check-work-item.ts", "--tlc"],
  },
];

/** Step names written in this file. A trial merge must still contain every name from main. */
export function gateStepNames(source: string): string[] {
  const names: string[] = [];
  for (const match of source.matchAll(/\{\s*name:\s*"([^"]+)"/g)) {
    const name = match[1];
    if (name !== undefined) names.push(name);
  }
  return names;
}

export function missingMainGateSteps(mainSource: string, mergedSource: string): string[] {
  const merged = new Set(gateStepNames(mergedSource));
  return gateStepNames(mainSource).filter((name) => !merged.has(name));
}
