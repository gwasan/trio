import assert from "node:assert/strict";
import { test } from "node:test";

import fc from "fast-check";

import { selectNodeTests } from "../src/select-tests.ts";
import { watchPropertyFile } from "./property-locks.ts";

watchPropertyFile();

const SEED = 20261216;
const RUNS = 100;

const universe = [
  "apps/orders/api/tests/entry.test.ts",
  "apps/orders/web/tests/entry.test.ts",
  "apps/payments/api/tests/entry.test.ts",
  "apps/payments/web/tests/entry.test.ts",
  "packages/cli/tests/graphical-pack.test.ts",
  "platform/gate/tests/scope.test.ts",
  "platform/portal/tests/server.test.ts",
  "template/fixtures/demo/apps/payments/api/tests/entry.test.ts",
];

const pool = [
  ...universe,
  "README.md",
  "docs/guide.md",
  "packages/cli/src/cli.ts",
  "packages/cli/src/check.ts",
  "scripts/build-dist.js",
  "scripts/pack-release.ts",
  "migrations/001.ts",
  "spikes/runtime/src/scheduler.ts",
  "template/app/package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "tsconfig.json",
  "config/base.yaml",
  "deploy/aws/check.sh",
  "platform/gate/src/run-tests.ts",
  ".github/workflows/gate.yml",
  "package.json",
  "apps/payments/api/src/index.ts",
  "apps/orders/web/src/index.ts",
  "specs/payments/story.md",
  "specs/orders/story.md",
];

const freshTests = [
  "",
  "apps/payments/api/tests/fresh.test.ts",
  "packages/cli/tests/fresh.test.ts",
  "template/fixtures/demo/apps/orders/web/tests/fresh.test.ts",
  "platform/portal/tests/fresh.test.ts",
];

function normalise(file: string): string {
  return file.replaceAll("\\", "/").replace(/^\.\//, "");
}

function isChangedTestFile(file: string): boolean {
  if (!file.endsWith(".test.ts") || !file.includes("/tests/")) return false;
  return (
    /^apps\/[a-z0-9-]+\/(?:api|web)\/tests\//.test(file) ||
    /^platform\/(?:.+\/)?tests\//.test(file) ||
    /^packages\/(?:.+\/)?tests\//.test(file) ||
    /^template\/fixtures\/demo\/apps\/[a-z0-9-]+\/(?:api|web)\/tests\//.test(file)
  );
}

function isBuildInput(file: string): boolean {
  const prefixes = ["packages/", "scripts/", "migrations/", "spikes/", "template/", "platform/", "config/", "deploy/"];
  if (prefixes.some((prefix) => file.startsWith(prefix))) return true;
  return new Set([
    "package.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "tsconfig.json",
    ".github/workflows/gate.yml",
    ".github/workflows/gate-reusable.yml",
  ]).has(file);
}

function teamName(file: string): string | undefined {
  const app = /^apps\/([a-z0-9-]+)\/(?:api|web)\//.exec(file)?.[1];
  if (app !== undefined) return app;
  return /^specs\/([a-z0-9-]+)\//.exec(file)?.[1];
}

function dependsOn(testFile: string, source: string): boolean {
  if (isBuildInput(source)) return true;
  const sourceTeam = teamName(source);
  const testTeam = teamName(testFile);
  return sourceTeam !== undefined && sourceTeam === testTeam;
}

test("changed test files and their dependents are selected", () => {
  assert.equal(SEED, 20261216);
  assert.ok(RUNS >= 100);
  const decorated = fc
    .tuple(fc.constantFrom(...pool), fc.constantFrom("plain" as const, "dot" as const, "slash" as const))
    .map(([path, form]) => {
      if (form === "dot") return `./${path}`;
      if (form === "slash") return path.replaceAll("/", "\\");
      return path;
    });
  const scenario = fc.tuple(fc.uniqueArray(decorated, { minLength: 1, maxLength: 4 }), fc.constantFrom(...freshTests)).map(
    ([changed, extra]) => ({
      discovered: extra === "" ? universe : [...universe, extra].sort(),
      diff: extra === "" ? changed : [...changed, extra],
    }),
  );
  fc.assert(
    fc.property(scenario, ({ discovered, diff }) => {
      const selected = new Set(selectNodeTests(discovered, diff));
      for (const file of diff) {
        const path = normalise(file);
        if (!isChangedTestFile(path) || !discovered.includes(path)) continue;
        if (!selected.has(path)) throw new Error(`changed test file ${path} was not selected from ${diff.join(", ")}`);
      }
      for (const testFile of discovered) {
        for (const file of diff) {
          const source = normalise(file);
          if (!dependsOn(testFile, source) || selected.has(testFile)) continue;
          throw new Error(`${testFile} depends on ${source} but was not selected from ${diff.join(", ")}`);
        }
      }
    }),
    { seed: SEED, numRuns: RUNS },
  );
});
