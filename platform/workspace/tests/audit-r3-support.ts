import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { generateWorkspaceProducts } from "../src/generate-products.ts";

export const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "user.name=seed", "-c", "user.email=seed@localhost", ...args], { cwd, encoding: "utf8" }).trim();

export const write = (root: string, rel: string, text: string): void => {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};

export function gate(cwd: string, env: NodeJS.ProcessEnv = {}): { status: number | null; out: string } {
  const ran = spawnSync(process.execPath, ["scripts/trio-product-gate.mjs"], {
    cwd,
    encoding: "utf8",
    timeout: 600_000,
    env: { ...process.env, NODE_PATH: join(process.cwd(), "node_modules"), ...env },
  });
  return { status: ran.status, out: String(ran.stdout ?? "") + String(ran.stderr ?? "") };
}

function teamConfig(root: string): void {
  write(root, "config/teams/team-a/team.yaml", ["targetRepos:", "  - name: web", "    repo: example/web", "    defaultBranch: main", "    ownedPaths:", '      - "apps/web/app/billing/**"', ""].join("\n"));
  write(root, "config/teams/team-b/team.yaml", ["targetRepos:", "  - name: web", "    repo: example/web", "    defaultBranch: main", "    ownedPaths:", '      - "apps/web/app/support/**"', ""].join("\n"));
}

export function workspace(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  write(root, "trio.config.yaml", ["products:", "  - name: web", "    repo: example/web", "    defaultBranch: main", "    role: frontend", "    stack: nextjs", "    path: products/web", "    contexts:", "      - billing", "      - support", ""].join("\n"));
  teamConfig(root);
  generateWorkspaceProducts(root);
  return root;
}
