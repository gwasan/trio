import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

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
