import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { changedPaths } from "./pr-diff.ts";
import { TEAM_NAME } from "./teams.ts";

export type WorkspacePackage = {
  readonly name: string;
  readonly team: string;
  readonly area: "apis" | "screens";
  readonly dir: string;
  readonly dependencies: readonly string[];
};

const TEAM_PATH = /^(?:apis|screens|specs|config\/teams)\/([a-z][a-z0-9-]{0,31})(?:\/|$)/;

export function teamFromChangedPath(file: string): string | undefined {
  const relative = file.replaceAll("\\", "/").replace(/^\.\//, "");
  return TEAM_PATH.exec(relative)?.[1];
}

export function readWorkspacePackages(root: string): WorkspacePackage[] {
  const found: WorkspacePackage[] = [];
  for (const area of ["apis", "screens"] as const) {
    const dir = join(root, area);
    if (!existsSync(dir)) continue;
    for (const team of readdirSync(dir)) {
      if (!TEAM_NAME.test(team)) continue;
      const pkgPath = join(root, area, team, "package.json");
      if (!existsSync(pkgPath)) continue;
      found.push(readPackage(area, team, pkgPath));
    }
  }
  return found.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
}

export function affectedPackages(changed: readonly string[], packages: readonly WorkspacePackage[]): string[] {
  const teams = new Set<string>();
  for (const file of changed) {
    const team = teamFromChangedPath(file);
    if (team !== undefined) teams.add(team);
  }
  const selected = new Set<string>();
  for (const pkg of packages) {
    if (teams.has(pkg.team)) selected.add(pkg.name);
  }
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

export function packageTaskFilters(root: string, env: NodeJS.ProcessEnv): readonly string[] | undefined {
  const number = env.PR_NUMBER;
  if (number === undefined || !/^[0-9]+$/.test(number)) return undefined;
  const changed = changedPaths(root, env);
  if (changed.length === 0) return undefined;
  return affectedPackages(changed, readWorkspacePackages(root));
}

function readPackage(area: "apis" | "screens", team: string, pkgPath: string): WorkspacePackage {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(pkgPath, "utf8"));
  } catch {
    throw new Error(`Fix: ${area}/${team}/package.json is not valid JSON.`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Fix: ${area}/${team}/package.json must be an object.`);
  }
  const record = parsed as Record<string, unknown>;
  if (typeof record.name !== "string" || record.name === "") {
    throw new Error(`Fix: ${area}/${team}/package.json needs a name.`);
  }
  return {
    name: record.name,
    team,
    area,
    dir: `${area}/${team}`,
    dependencies: dependencyNames(record),
  };
}

function dependencyNames(record: Record<string, unknown>): string[] {
  const names: string[] = [];
  for (const key of ["dependencies", "devDependencies", "peerDependencies"]) {
    const block = record[key];
    if (typeof block !== "object" || block === null || Array.isArray(block)) continue;
    names.push(...Object.keys(block as Record<string, unknown>));
  }
  return names;
}
