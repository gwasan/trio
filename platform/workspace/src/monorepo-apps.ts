import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type DeployableApp = {
  readonly dir: string;
  readonly packageName: string;
  readonly dockerfile: string;
};

export function isTurboAppsMonorepo(root: string): boolean {
  return existsSync(join(root, "turbo.json")) && existsSync(join(root, "apps")) && statSync(join(root, "apps")).isDirectory();
}

export function deployableApps(root: string): DeployableApp[] {
  if (!isTurboAppsMonorepo(root)) return [];
  const apps: DeployableApp[] = [];
  for (const name of readdirSync(join(root, "apps")).sort()) {
    const dir = join(root, "apps", name);
    const pkgPath = join(dir, "package.json");
    if (!existsSync(pkgPath) || !statSync(dir).isDirectory()) continue;
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { name?: unknown; scripts?: { build?: unknown } };
      if (typeof pkg.scripts?.build !== "string" || pkg.scripts.build.trim() === "") continue;
      const packageName = typeof pkg.name === "string" && pkg.name !== "" ? pkg.name : name;
      apps.push({ dir: "apps/" + name, packageName, dockerfile: "apps/" + name + "/Dockerfile" });
    } catch {
      continue;
    }
  }
  if (apps.length === 1 && existsSync(join(root, "Dockerfile"))) return [];
  return apps;
}

export function ensureTurborepoTestSetup(root: string): string[] {
  if (!isTurboAppsMonorepo(root)) return [];
  const written: string[] = [];
  const pkgPath = join(root, "package.json");
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { scripts?: Record<string, string> };
      const scripts = { ...(pkg.scripts ?? {}) };
      if (typeof scripts.test !== "string" || scripts.test.trim() === "") {
        scripts.test = "turbo run test";
        writeFileSync(pkgPath, JSON.stringify({ ...pkg, scripts }, null, 2) + "\n");
        written.push("package.json");
      }
    } catch {
      return written;
    }
  }
  const turboPath = join(root, "turbo.json");
  try {
    const turbo = JSON.parse(readFileSync(turboPath, "utf8")) as { tasks?: Record<string, unknown> };
    const tasks = { ...(turbo.tasks ?? {}) };
    if (tasks.test === undefined) {
      tasks.test = { dependsOn: ["^test"] };
      writeFileSync(turboPath, JSON.stringify({ ...turbo, tasks }, null, 2) + "\n");
      written.push("turbo.json");
    }
  } catch {
    return written;
  }
  return written;
}

export function gitWorkTree(root: string): boolean {
  const ran = spawnSync("git", ["rev-parse", "--is-inside-work-tree"], { cwd: root, encoding: "utf8" });
  return ran.status === 0 && String(ran.stdout).trim() === "true";
}

export function gitBaseRef(root: string): string {
  const named = String(process.env.GITHUB_BASE_REF ?? "").trim();
  const candidates: string[] = [];
  if (named !== "") candidates.push("origin/" + named, named);
  candidates.push("origin/main", "main");
  for (const candidate of candidates) {
    const ran = spawnSync("git", ["rev-parse", "--verify", candidate], { cwd: root, encoding: "utf8" });
    if (ran.status === 0) return candidate;
  }
  return "";
}

export function turboCanUseAffected(root: string): boolean {
  return gitWorkTree(root) && gitBaseRef(root) !== "" && changedProductPaths(root).length > 0;
}

export function changedProductPaths(root: string): string[] {
  if (!gitWorkTree(root)) return [];
  const changed = new Set<string>();
  const add = (args: string[]) => {
    const ran = spawnSync("git", args, { cwd: root, encoding: "utf8" });
    if (ran.status !== 0) return;
    for (const line of String(ran.stdout).split("\n")) {
      const rel = line.trim().replaceAll("\\", "/");
      if (rel !== "") changed.add(rel);
    }
  };
  add(["diff", "--name-only", "HEAD"]);
  add(["diff", "--name-only", "--cached"]);
  add(["ls-files", "--others", "--exclude-standard"]);
  const base = gitBaseRef(root);
  if (base !== "") {
    const merge = spawnSync("git", ["merge-base", base, "HEAD"], { cwd: root, encoding: "utf8" });
    const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" });
    if (merge.status === 0) {
      const mergeBase = String(merge.stdout).trim();
      const headSha = String(head.stdout).trim();
      if (mergeBase !== "" && mergeBase !== headSha) add(["diff", "--name-only", mergeBase + "..HEAD"]);
    }
  }
  return [...changed];
}

export function affectedDeployableApps(root: string): DeployableApp[] {
  const apps = deployableApps(root);
  if (apps.length === 0) return [];
  if (!turboCanUseAffected(root)) return apps;
  const changed = changedProductPaths(root);
  if (changed.length === 0) return apps;
  const selected = apps.filter((app) => changed.some((file) => file === app.dir || file.startsWith(app.dir + "/")));
  const shared = changed.some((file) => !file.startsWith("apps/") && !file.startsWith("packages/"));
  const packageChange = changed.some((file) => file.startsWith("packages/"));
  if (shared || packageChange || selected.length === 0) return apps;
  return selected;
}

export function monorepoDockerfileProblems(root: string, check: (root: string, dockerfilePath?: string) => string[]): string[] {
  const apps = deployableApps(root);
  if (apps.length === 0) return check(root, "Dockerfile");
  const problems: string[] = [];
  for (const app of apps) {
    const found = check(root, app.dockerfile);
    if (found.length === 0) {
      const text = readFileSync(join(root, app.dockerfile), "utf8");
      if (!/turbo\s+prune\s+/.test(text)) {
        problems.push("Fix: " + app.dockerfile + " must use turbo prune " + app.packageName + " --docker, as in the Turborepo with-docker example. Build it from the repository root with docker build -f " + app.dockerfile + " .");
      }
      continue;
    }
    problems.push(found[0] ?? "Fix: " + app.dockerfile + " is missing.");
    problems.push("Fix: this repository is a Turborepo with apps/*. Put a Dockerfile in each deployable app, for example " + app.dockerfile + ", using turbo prune " + app.packageName + " --docker. Do not add a root Dockerfile.");
  }
  return problems;
}
