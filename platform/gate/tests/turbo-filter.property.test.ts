import assert from "node:assert/strict";
import { test } from "node:test";

import fc from "fast-check";

import { affectedPackages, type WorkspacePackage } from "../src/turbo-filter.ts";
import { watchPropertyFile } from "./property-locks.ts";

watchPropertyFile();

const SEED = 20261216;
const RUNS = 100;
const TEAMS = ["a", "ab", "pay", "payment", "ledger", "billing"] as const;

type Area = "api" | "web";

function oracleTeam(file: string): string | undefined {
  const relative = file.replaceAll("\\", "/").replace(/^\.\//, "");
  const parts = relative.split("/");
  if (parts[0] === "config" && parts[1] === "teams" && parts[2] !== undefined && /^[a-z][a-z0-9-]{0,31}$/.test(parts[2])) {
    return parts[2];
  }
  if (parts[0] === "apps" && parts[1] !== undefined && /^[a-z][a-z0-9-]{0,31}$/.test(parts[1])) return parts[1];
  if (parts[0] === "specs" && parts[1] !== undefined && /^[a-z][a-z0-9-]{0,31}$/.test(parts[1])) return parts[1];
  return undefined;
}

function oracle(changed: readonly string[], packages: readonly WorkspacePackage[]): string[] {
  const teams = new Set<string>();
  for (const file of changed) {
    const team = oracleTeam(file);
    if (team !== undefined) teams.add(team);
  }
  const selected = new Set(packages.filter((pkg) => teams.has(pkg.team)).map((pkg) => pkg.name));
  const queue = [...selected];
  for (let index = 0; index < queue.length; index += 1) {
    const name = queue[index];
    if (name === undefined) continue;
    for (const pkg of packages) {
      if (selected.has(pkg.name)) continue;
      if (!pkg.dependencies.includes(name)) continue;
      selected.add(pkg.name);
      queue.push(pkg.name);
    }
  }
  return [...selected].sort();
}

function changedPool(teams: readonly string[]): string[] {
  const files = ["README.md", "docs/guide.md", "platform/gate/src/check.ts", "apps/not-a-team/api/src/index.ts"];
  for (const team of teams) {
    files.push(
      `apps/${team}/api/src/index.ts`,
      `apps/${team}/web/app/page.tsx`,
      `specs/${team}/story.md`,
      `config/teams/${team}/team.yaml`,
      `apps/${team}/api`,
    );
  }
  return files;
}

test("turbo filtering never skips a team whose files changed", () => {
  assert.equal(SEED, 20261216);
  assert.ok(RUNS >= 100);
  const scenario = fc.uniqueArray(fc.constantFrom(...TEAMS), { minLength: 1, maxLength: 4 }).chain((teams) => {
    const bases = teams.flatMap((team) => {
      const areas: readonly Area[] = ["api", "web"];
      return areas.map((area) => ({
        name: `@app/${team}-${area}`,
        team,
        area,
        dir: `apps/${team}/${area}`,
      }));
    });
    const names = bases.map((pkg) => pkg.name);
    return fc.tuple(
      fc.tuple(
        ...bases.map((pkg) => {
          const others = names.filter((name) => name !== pkg.name);
          return fc.subarray(others, { minLength: 0, maxLength: Math.min(2, others.length) }).map((dependencies) => ({
            ...pkg,
            dependencies,
          }));
        }),
      ),
      fc.array(fc.constantFrom(...changedPool(teams)), { minLength: 1, maxLength: 5 }),
    );
  });
  fc.assert(
    fc.property(scenario, ([built, changed]) => {
      const packages = built.flat();
      const actual = affectedPackages(changed, packages);
      const want = oracle(changed, packages);
      if (actual.join(",") !== want.join(",")) {
        throw new Error(`selected ${actual.join(",")} wanted ${want.join(",")} for ${changed.join(",")}`);
      }
      for (const file of changed) {
        const team = oracleTeam(file);
        if (team === undefined) continue;
        for (const pkg of packages) {
          if (pkg.team !== team) continue;
          if (!actual.includes(pkg.name)) throw new Error(`skipped ${pkg.name} after ${file}`);
        }
      }
    }),
    { seed: SEED, numRuns: RUNS },
  );
});
