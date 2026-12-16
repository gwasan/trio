import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";

const plainName = /^[A-Za-z0-9-]+$/;

export type SpecFile = {
  readonly team: string;
  readonly identifier: string;
  /** Accepted and ignored. The path is the work item id, so a slug change does not write a second file. */
  readonly name?: string;
  readonly body: string;
};

export function specRelativePath(item: Pick<SpecFile, "team" | "identifier" | "name">): string {
  if (!plainName.test(item.team) || !plainName.test(item.identifier)) {
    throw new Error(
      "Fix: the team and the work item id must be plain names. The spec path is specs/<team>/<identifier>.md, not a slug.",
    );
  }
  return `specs/${item.team}/${item.identifier}.md`;
}

function workItemId(text: string): string | undefined {
  const visible = text.replace(/```[\s\S]*?```/g, "");
  return /^identifier:\s*["']?([A-Za-z0-9-]+)["']?\s*$/m.exec(visible)?.[1];
}

function specMarkdown(dir: string, root: string, files: string[]): void {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (name === "node_modules" || name === ".git" || name === "dist") continue;
    const path = join(dir, name);
    const rel = relative(root, path).replaceAll("\\", "/");
    if (rel === "platform/gate/fixtures" || rel.startsWith("platform/gate/fixtures/")) continue;
    if (statSync(path).isDirectory()) {
      specMarkdown(path, root, files);
      continue;
    }
    if (/(?:^|\/)specs\//.test(rel) && name.toLowerCase().endsWith(".md")) files.push(path);
  }
}

export function writeSpec(root: string, item: SpecFile): string {
  const written = specRelativePath(item);
  const absolute = join(root, written);
  mkdirSync(join(root, "specs", item.team), { recursive: true });
  writeFileSync(absolute, item.body, "utf8");
  const copies: string[] = [];
  specMarkdown(root, root, copies);
  for (const path of copies) {
    if (relative(root, path).replaceAll("\\", "/") === written) continue;
    if (workItemId(readFileSync(path, "utf8")) !== item.identifier) continue;
    rmSync(path);
  }
  return written;
}
