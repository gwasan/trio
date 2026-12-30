import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const actionName = /^[\w-]+\/[\w-]+(?:@[\w.-]+)?$/;

export function missingReadmePaths(readme: string, root: string): string[] {
  return readmePaths(readme).filter((token) => {
    if (isAllowedReadmePath(token)) return false;
    if (token.includes("..")) return true;
    return !readmePathExists(root, token);
  });
}

function isAllowedReadmePath(token: string): boolean {
  return token === "../example-app" || actionName.test(token);
}

function readmePaths(readme: string): string[] {
  const paths: string[] = [];
  const pattern = /(?:^|[\s`"'(=])((?:[\w.-]+\/)+[\w*.@-]*)/g;
  for (const match of readme.matchAll(pattern)) {
    const token = (match[1] ?? "").replace(/\/$/, "").replace(/[.,;:]+$/, "");
    if (token === "" || token.endsWith(".tgz") || token.includes("<") || /^\d+(?:\/\d+)+$/.test(token)) continue;
    const start = match.index ?? 0;
    const before = readme.slice(Math.max(0, start - 12), start);
    if (before.includes("://")) continue;
    paths.push(token);
  }
  return [...new Set(paths)];
}

function readmePathExists(root: string, token: string): boolean {
  const cleaned = token.replace(/^gwasan\/trio\//, "");
  for (const candidate of [cleaned, join("template/app", cleaned), join("template/fixtures/demo", cleaned)]) {
    if (candidate.includes("*")) {
      if (starExists(root, candidate)) return true;
      continue;
    }
    if (existsSync(join(root, candidate))) return true;
  }
  return false;
}

function starExists(root: string, pattern: string): boolean {
  const star = pattern.indexOf("*");
  const prefix = pattern.slice(0, star).replace(/\/$/, "");
  const dir = join(root, prefix);
  if (!existsSync(dir)) return false;
  const rest = pattern.slice(star);
  const expression = new RegExp(`^${rest.replace(/[.+^${}()|[\]\\]/g, "\\$&").replaceAll("*", "[^/]*")}$`);
  function walk(current: string, relative: string): boolean {
    for (const name of readdirSync(current)) {
      const next = join(current, name);
      const rel = relative === "" ? name : `${relative}/${name}`;
      if (expression.test(rel)) return true;
      if (statSync(next).isDirectory() && walk(next, rel)) return true;
    }
    return false;
  }
  return walk(dir, "");
}
