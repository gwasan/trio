import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

import { changedPaths } from "./pr-diff.ts";
import { isDeclaredBuildOutput } from "./stack-profile.ts";
import { TEAM_NAME } from "./teams.ts";

export type WorkspacePackage = {
  readonly name: string;
  readonly team: string;
  readonly area: "api" | "web";
  readonly dir: string;
  readonly dependencies: readonly string[];
};

const TEAM_PATH =
  /^(?:apps\/([a-z][a-z0-9-]{0,31})(?:\/|$)|specs\/([a-z][a-z0-9-]{0,31})(?:\/|$)|config\/teams\/([a-z][a-z0-9-]{0,31})(?:\/|$))/;

export function teamFromChangedPath(file: string): string | undefined {
  const relative = file.replaceAll("\\", "/").replace(/^\.\//, "");
  const match = TEAM_PATH.exec(relative);
  return match?.[1] ?? match?.[2] ?? match?.[3];
}

function readFlatPackages(root: string, nested: readonly WorkspacePackage[]): WorkspacePackage[] {
  const found: WorkspacePackage[] = [];
  const nestedDirs = new Set(nested.map((pkg) => pkg.dir.split("/")[1]));
  for (const area of ["apps", "packages"] as const) {
    const base = join(root, area);
    if (!existsSync(base)) continue;
    for (const name of readdirSync(base).sort()) {
      if (area === "apps" && nestedDirs.has(name)) continue;
      const pkgPath = join(base, name, "package.json");
      if (!existsSync(pkgPath) || !statSync(join(base, name)).isDirectory()) continue;
      const pkg = readPackage(name.endsWith("-api") ? "api" : "web", name, pkgPath, `${area}/${name}`);
      found.push({ ...pkg, dir: `${area}/${name}` });
    }
  }
  return found;
}

export function readWorkspacePackages(root: string): WorkspacePackage[] {
  const found: WorkspacePackage[] = [];
  const apps = join(root, "apps");
  if (existsSync(apps)) {
  for (const team of readdirSync(apps)) {
    if (!TEAM_NAME.test(team)) continue;
    for (const area of ["api", "web"] as const) {
      const pkgPath = join(apps, team, area, "package.json");
      if (!existsSync(pkgPath)) continue;
      found.push(readPackage(area, team, pkgPath));
    }
  }
  }
  found.push(...readFlatPackages(root, found));
  const edges = importEdges(root, found);
  const withImports = found.map((pkg) => ({
    ...pkg,
    dependencies: [...new Set([...pkg.dependencies, ...(edges.get(pkg.name) ?? [])])].sort(),
  }));
  return withImports.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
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
  const flat = packages.filter((pkg) => !/^apps\/[^/]+\/(?:api|web)$/.test(pkg.dir));
  if (flat.length > 0) {
    let shared = false;
    for (const file of changed) {
      const relative = file.replaceAll("\\", "/").replace(/^\.\//, "");
      const owner = [...packages].sort((left, right) => right.dir.length - left.dir.length).find((pkg) => relative === pkg.dir || relative.startsWith(`${pkg.dir}/`));
      if (owner === undefined) {
        if (!relative.startsWith("specs/") && !relative.startsWith("config/teams/")) shared = true;
        continue;
      }
      selected.add(owner.name);
    }
    if (shared) for (const pkg of packages) selected.add(pkg.name);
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

function readPackage(area: "api" | "web", team: string, pkgPath: string, dir = `apps/${team}/${area}`): WorkspacePackage {
  const display = `${dir}/package.json`;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(pkgPath, "utf8"));
  } catch {
    throw new Error(`Fix: ${display} is not valid JSON.`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Fix: ${display} must be an object.`);
  }
  const record = parsed as Record<string, unknown>;
  if (typeof record.name !== "string" || record.name === "") {
    throw new Error(`Fix: ${display} needs a name.`);
  }
  return {
    name: record.name,
    team,
    area,
    dir: `apps/${team}/${area}`,
    dependencies: dependencyNames(record),
  };
}

const SOURCE = /\.(?:[cm]?tsx?|[cm]?jsx?)$/;
const RELATIVE_IMPORT = /(?:^|[^\w$])(?:from|import)\s*(?:\(\s*)?["'](\.[^"']+)["']/g;

function sourceFiles(root: string, dir: string, out: string[]): void {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === ".turbo" || name === ".pnpm-shared-store") continue;
    const path = join(dir, name);
    const rel = relative(root, path).replaceAll("\\", "/");
    if (isDeclaredBuildOutput(root, rel)) continue;
    if (statSync(path).isDirectory()) {
      sourceFiles(root, path, out);
      continue;
    }
    if (SOURCE.test(name)) out.push(path);
  }
}

function resolvedRelative(fromFile: string, specifier: string): string | undefined {
  const parts = fromFile.split("/");
  parts.pop();
  for (const segment of specifier.replaceAll("\\", "/").split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (parts.length === 0) return undefined;
      parts.pop();
      continue;
    }
    parts.push(segment);
  }
  if (parts.includes("..") || parts.includes("")) return undefined;
  return parts.join("/");
}

function importEdges(root: string, packages: readonly WorkspacePackage[]): Map<string, readonly string[]> {
  const owners = [...packages].sort((left, right) => right.dir.length - left.dir.length);
  const edges = new Map<string, readonly string[]>();
  for (const pkg of packages) {
    const dir = join(root, pkg.dir);
    const files: string[] = [];
    if (existsSync(dir)) sourceFiles(root, dir, files);
    const deps = new Set<string>();
    for (const file of files) {
      const rel = file.slice(root.length + 1).replaceAll("\\", "/");
      const text = readFileSync(file, "utf8");
      for (const match of text.matchAll(RELATIVE_IMPORT)) {
        const specifier = match[1];
        if (specifier === undefined || !specifier.startsWith(".")) continue;
        const target = resolvedRelative(rel, specifier);
        if (target === undefined) continue;
        const owner = owners.find((item) => target === item.dir || target.startsWith(`${item.dir}/`));
        if (owner !== undefined && owner.name !== pkg.name) deps.add(owner.name);
      }
    }
    edges.set(pkg.name, [...deps]);
  }
  return edges;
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
