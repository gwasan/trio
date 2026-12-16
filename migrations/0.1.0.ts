export const to = "0.1.0";

const TEAM = "[a-z][a-z0-9-]{0,31}";

function movedPath(path: string): string | undefined {
  if (path === "apis" || path.startsWith("apis/") || path === "screens" || path.startsWith("screens/")) {
    const api = new RegExp(`^apis/(${TEAM})/(.*)$`).exec(path);
    if (api?.[1] !== undefined && api[2] !== undefined) return `apps/${api[1]}/api/${api[2]}`;
    const web = new RegExp(`^screens/(${TEAM})/(.*)$`).exec(path);
    if (web?.[1] !== undefined && web[2] !== undefined) return `apps/${web[1]}/web/${web[2]}`;
    return undefined;
  }
  return path;
}

function rewrite(path: string, text: string): string {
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

export function migrate(files: ReadonlyMap<string, string>): Map<string, string> {
  const next = new Map<string, string>();
  for (const [path, text] of files) {
    const moved = movedPath(path);
    if (moved === undefined) continue;
    if (moved !== path && files.has(moved)) continue;
    next.set(moved, rewrite(moved, text));
  }
  return next;
}
