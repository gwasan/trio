export const to = "0.1.0";

const TEAM = "[a-z][a-z0-9-]{0,31}";
const SOURCE = /\.(?:[cm]?tsx?|[cm]?jsx?)$/;

export function relocatedPath(path: string): string | undefined {
  if (path === "apis" || path.startsWith("apis/") || path === "screens" || path.startsWith("screens/")) {
    const api = new RegExp(`^apis/(${TEAM})/(.*)$`).exec(path);
    if (api?.[1] !== undefined && api[2] !== undefined) return `apps/${api[1]}/api/${api[2]}`;
    const web = new RegExp(`^screens/(${TEAM})/(.*)$`).exec(path);
    if (web?.[1] !== undefined && web[2] !== undefined) return `apps/${web[1]}/web/${web[2]}`;
    return undefined;
  }
  return path;
}

function resolveRelative(fromFile: string, specifier: string): string | undefined {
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

function relativeSpecifier(fromFile: string, toFile: string): string {
  const from = fromFile.split("/").slice(0, -1);
  const to = toFile.split("/");
  let index = 0;
  while (index < from.length && index < to.length && from[index] === to[index]) index += 1;
  const parts = [...Array.from({ length: from.length - index }, () => ".."), ...to.slice(index)];
  const specifier = parts.join("/");
  return specifier.startsWith(".") ? specifier : `./${specifier}`;
}

function packageOf(path: string): { readonly team: string; readonly area: string } | undefined {
  const match = /^apps\/([a-z][a-z0-9-]{0,31})\/(api|web)\//.exec(path);
  if (match?.[1] === undefined || match[2] === undefined) return undefined;
  return { team: match[1], area: match[2] };
}

function publicFix(importer: string, target: string): string | undefined {
  const here = packageOf(importer);
  const there = packageOf(target);
  if (here === undefined || there === undefined || here.team === there.team) return undefined;
  const publicFile = `apps/${there.team}/${there.area}/src/public.ts`;
  if (target === publicFile) return undefined;
  const current = relativeSpecifier(importer, target);
  const next = relativeSpecifier(importer, publicFile);
  return `void "Fix: change ${current} to ${next}. Cross-team imports must target src/public.ts.";`;
}

function rewriteImports(oldPath: string, newPath: string, text: string): string {
  const pattern = /((?:^|[^\w$])(?:from|import)\s*(?:\(\s*)?)(["'])(\.[^"']+)\2/g;
  let out = "";
  let cursor = 0;
  for (const match of text.matchAll(pattern)) {
    const index = match.index ?? 0;
    const lead = match[1] ?? "";
    const quote = match[2] ?? '"';
    const specifier = match[3] ?? "";
    const resolved = resolveRelative(oldPath, specifier);
    const target = resolved === undefined ? undefined : relocatedPath(resolved);
    const nextSpecifier = target === undefined ? specifier : relativeSpecifier(newPath, target);
    out += text.slice(cursor, index);
    out += `${lead}${quote}${nextSpecifier}${quote}`;
    cursor = index + match[0].length;
    if (text[cursor] === ";") {
      out += ";";
      cursor += 1;
    }
    if (target !== undefined) {
      const fix = publicFix(newPath, target);
      if (fix !== undefined) out += `\n${fix}`;
    }
  }
  out += text.slice(cursor);
  return out;
}

function rewriteText(path: string, text: string): string {
  let next = text.replaceAll('  - "apis/*"\n', '  - "apps/*/*"\n').replaceAll('  - "screens/*"\n', "");
  next = next.replace(new RegExp(`(^|[^\\w.-])apis/(${TEAM})/`, "g"), "$1apps/$2/api/");
  next = next.replace(new RegExp(`(^|[^\\w.-])screens/(${TEAM})/`, "g"), "$1apps/$2/web/");
  if (path === "pnpm-workspace.yaml" && !next.includes("allowBuilds:")) {
    next = `${next.endsWith("\n") ? next : `${next}\n`}allowBuilds:\n  trio: true\n`;
  }
  if (path.endsWith("Dockerfile")) {
    next = next.replaceAll("COPY screens ./screens\n", "").replaceAll("COPY screens ./screens", "");
    next = next.replaceAll("COPY apis ./apis", "COPY apps ./apps");
    next = next.replaceAll("pnpm install --ignore-scripts", "pnpm install");
  }
  return next;
}

function rewrite(oldPath: string, newPath: string, text: string): string {
  if (SOURCE.test(newPath)) return rewriteImports(oldPath, newPath, text);
  return rewriteText(newPath, text);
}

export function migrate(files: ReadonlyMap<string, string>): Map<string, string> {
  const next = new Map<string, string>();
  for (const [path, text] of files) {
    const moved = relocatedPath(path);
    if (moved === undefined) continue;
    if (moved !== path && files.has(moved)) continue;
    next.set(moved, rewrite(path, moved, text));
  }
  const packages = new Set<string>();
  for (const path of next.keys()) {
    const match = /^apps\/([a-z][a-z0-9-]{0,31})\/(api|web)\//.exec(path);
    if (match?.[1] !== undefined && match[2] !== undefined) packages.add(`apps/${match[1]}/${match[2]}`);
  }
  for (const folder of packages) {
    const file = `${folder}/src/public.ts`;
    if (!next.has(file)) next.set(file, "export {};\n");
  }
  return next;
}
