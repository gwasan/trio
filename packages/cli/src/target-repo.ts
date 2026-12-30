export type TargetRepo = {
  readonly name: string;
  readonly repo: string;
  readonly defaultBranch: string;
  readonly role?: "frontend" | "backend" | "fullstack";
  readonly stack?: string;
  readonly path?: string;
  readonly ownedPaths?: readonly string[];
  readonly sharedPaths?: readonly { readonly path: string; readonly owner: string }[];
  readonly contexts?: readonly string[];
};

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const NAME = /^[a-z][a-z0-9-]{0,63}$/;
const BRANCH = /^[A-Za-z0-9._/-]{1,128}$/;

function defaultName(repo: string): string {
  const raw = repo.split("/")[1] ?? "";
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!NAME.test(cleaned)) {
    throw new Error(`Fix: --target-repo ${repo} needs a name. Pass name=owner/repo:branch.`);
  }
  return cleaned;
}

export function parseTargetRepoSpec(spec: string): TargetRepo {
  const trimmed = spec.trim();
  const named = /^([^=]+)=([^:]+)(?::(.+))?$/.exec(trimmed);
  if (named?.[1] !== undefined && named[2] !== undefined) {
    const name = named[1];
    const repo = named[2];
    const defaultBranch = named[3] ?? "main";
    if (!NAME.test(name) || !REPO.test(repo) || !BRANCH.test(defaultBranch) || defaultBranch.includes("..")) {
      throw new Error(`Fix: --target-repo ${trimmed} must be owner/repo or name=owner/repo:branch.`);
    }
    return { name, repo, defaultBranch };
  }
  const plain = /^([^:]+)(?::(.+))?$/.exec(trimmed);
  const repo = plain?.[1];
  const defaultBranch = plain?.[2] ?? "main";
  if (repo === undefined || !REPO.test(repo) || !BRANCH.test(defaultBranch) || defaultBranch.includes("..")) {
    throw new Error(`Fix: --target-repo ${trimmed} must be owner/repo or name=owner/repo:branch.`);
  }
  return { name: defaultName(repo), repo, defaultBranch };
}

export function parseTargetRepoList(values: readonly string[]): TargetRepo[] {
  const repos: TargetRepo[] = [];
  const names = new Set<string>();
  for (const value of values) {
    for (const part of value.split(",")) {
      const spec = part.trim();
      if (spec === "") continue;
      const parsed = parseTargetRepoSpec(spec);
      if (names.has(parsed.name)) {
        throw new Error(`Fix: --target-repo name ${parsed.name} is listed twice.`);
      }
      names.add(parsed.name);
      repos.push(parsed);
    }
  }
  if (repos.length === 0) throw new Error("Fix: --target-repo needs owner/repo or name=owner/repo:branch.");
  return repos;
}

export function targetRepoYaml(repos: readonly TargetRepo[]): string {
  return repos
    .map((repo) => {
      const lines = [`  - name: ${repo.name}`, `    repo: ${repo.repo}`, `    defaultBranch: ${repo.defaultBranch}`];
      if (repo.role !== undefined) lines.push(`    role: ${repo.role}`);
      if (repo.stack !== undefined) lines.push(`    stack: ${repo.stack}`);
      if (repo.path !== undefined) lines.push(`    path: ${repo.path}`);
      if (repo.ownedPaths !== undefined && repo.ownedPaths.length > 0) {
        lines.push("    ownedPaths:");
        for (const pattern of repo.ownedPaths) lines.push(`      - ${JSON.stringify(pattern)}`);
      }
      if (repo.sharedPaths !== undefined && repo.sharedPaths.length > 0) {
        lines.push("    sharedPaths:");
        for (const rule of repo.sharedPaths) {
          lines.push(`      - path: ${JSON.stringify(rule.path)}`);
          lines.push(`        owner: ${rule.owner}`);
        }
      }
      if (repo.contexts !== undefined && repo.contexts.length > 0) {
        lines.push("    contexts:");
        for (const context of repo.contexts) lines.push(`      - ${JSON.stringify(context)}`);
      }
      return lines.join("\n");
    })
    .join("\n");
}
