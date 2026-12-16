import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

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
  return /^identifier:\s*["']?([A-Za-z0-9-]+)["']?\s*$/m.exec(text)?.[1];
}

export function writeSpec(root: string, item: SpecFile): string {
  const relative = specRelativePath(item);
  const directory = join(root, "specs", item.team);
  mkdirSync(directory, { recursive: true });
  const absolute = join(root, relative);
  writeFileSync(absolute, item.body, "utf8");
  for (const name of readdirSync(directory)) {
    if (!name.endsWith(".md") || name === `${item.identifier}.md`) continue;
    const path = join(directory, name);
    if (workItemId(readFileSync(path, "utf8")) !== item.identifier) continue;
    rmSync(path);
  }
  return relative;
}
