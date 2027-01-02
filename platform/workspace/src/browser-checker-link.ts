import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const BROWSER_CHECKERS = ["@playwright/test", "@axe-core/playwright", "playwright", "playwright-core", "axe-core"] as const;

export function resolvedCheckerSourceRoot(explicit?: string): string {
  if (explicit !== undefined && explicit !== "") return explicit;
  const injected = process.env.TRIO_CHECKER_SOURCE;
  if (injected !== undefined && injected !== "") return injected;
  return "/opt/playwright/node_modules";
}

export function checkerPresent(sourceRoot: string, name: string): boolean {
  return existsSync(join(sourceRoot, ...name.split("/"), "package.json"));
}

export function productCheckerInstalled(root: string, name: string): boolean {
  return existsSync(join(root, "node_modules", ...name.split("/"), "package.json"));
}

export function browserCheckerLinkRoots(root: string): string[] {
  const roots = [root];
  for (const area of ["apps", "packages"]) {
    const dir = join(root, area);
    if (!existsSync(dir)) continue;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name === "node_modules") continue;
      const child = join(dir, entry.name);
      if (existsSync(join(child, "package.json"))) roots.push(child);
    }
  }
  return roots;
}

export function browserCheckersFor(linkRoot: string, root: string): readonly string[] {
  if (linkRoot === root && existsSync(join(root, "apps"))) {
    return BROWSER_CHECKERS.filter((name) => name !== "playwright" && name !== "playwright-core");
  }
  return BROWSER_CHECKERS;
}

function declaredNames(dir: string): string[] {
  const pkgPath = join(dir, "package.json");
  if (!existsSync(pkgPath)) return [];
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { dependencies?: unknown; devDependencies?: unknown };
    const names = (value: unknown): string[] =>
      value !== null && typeof value === "object" ? Object.keys(value as Record<string, unknown>) : [];
    return [...names(pkg.dependencies), ...names(pkg.devDependencies)];
  } catch {
    return [];
  }
}

export function productDeclaredDependencyNames(root: string): Set<string> {
  const names = new Set<string>();
  const visit = (dir: string): void => {
    for (const name of declaredNames(dir)) names.add(name);
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name === "node_modules" || entry.name === ".git") continue;
      const child = join(dir, entry.name);
      try {
        if (lstatSync(child).isSymbolicLink()) continue;
      } catch {
        continue;
      }
      visit(child);
    }
  };
  visit(root);
  return names;
}

export function productDeclaresBrowserChecker(root: string, name: string): boolean {
  const declared = productDeclaredDependencyNames(root);
  if (name === "@playwright/test" || name === "playwright" || name === "playwright-core") {
    return declared.has("@playwright/test") || declared.has("playwright");
  }
  if (name === "@axe-core/playwright") return declared.has("@axe-core/playwright");
  if (name === "axe-core") return declared.has("axe-core") || declared.has("@axe-core/playwright");
  return declared.has(name);
}
