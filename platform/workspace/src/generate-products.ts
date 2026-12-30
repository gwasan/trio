import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { loadConfiguredTeams, loadRepoPathOwnership, loadTargetRepos } from "./config.ts";
import { preparePathOwnership } from "./path-ownership.ts";
import { resolveStackAdapter } from "./adapters/index.ts";
import { attachProductGate } from "./product-gate.ts";
import { loadProductWorkspace, type ProductRepo } from "./product-config.ts";

export function writeProductLockfile(checkout: string): string | undefined {
  if (!existsSync(join(checkout, "pnpm-workspace.yaml"))) return undefined;
  const ran = spawnSync("pnpm", ["install", "--lockfile-only", "--ignore-scripts"], {
    cwd: checkout,
    encoding: "utf8",
    timeout: 300_000,
    env: { ...process.env, COREPACK_ENABLE_DOWNLOAD_PROMPT: "0" },
  });
  if (ran.status !== 0 || !existsSync(join(checkout, "pnpm-lock.yaml"))) {
    const detail = String(ran.stdout ?? "") + String(ran.stderr ?? "") + (ran.error ? ran.error.message : "");
    return "Fix: could not write pnpm-lock.yaml with pnpm install --lockfile-only. " + detail.trim();
  }
  return undefined;
}

export function productCheckoutPath(root: string, product: ProductRepo): string {
  if (product.path !== undefined && product.path !== "") return join(root, product.path);
  return join(root, "products", product.name);
}

export function generateProductRepo(root: string, product: ProductRepo): string[] {
  const checkout = productCheckoutPath(root, product);
  mkdirSync(checkout, { recursive: true });
  const adapter = resolveStackAdapter(product.stack, checkout);
  const written: string[] = [];
  for (const file of adapter.scaffold({ name: product.name, role: product.role, ...(product.contexts ? { contexts: product.contexts } : {}) })) {
    const path = join(checkout, file.path);
    if (existsSync(path)) continue;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, file.content.endsWith("\n") ? file.content : `${file.content}\n`);
    written.push(file.path);
  }
  written.push(...attachProductGate(checkout, adapter.id));
  if (!existsSync(join(checkout, "pnpm-lock.yaml"))) {
    const lockProblem = writeProductLockfile(checkout);
    if (lockProblem !== undefined) throw new Error(lockProblem);
    if (existsSync(join(checkout, "pnpm-lock.yaml"))) written.push("pnpm-lock.yaml");
  }
  return written;
}

export function generateWorkspaceProducts(root: string, onlyProduct?: string): { readonly products: readonly string[]; readonly files: readonly string[] } {
  const workspace = loadProductWorkspace(root);
  const files: string[] = [];
  const products: string[] = [];
  for (const product of workspace.products) {
    if (onlyProduct !== undefined && product.name !== onlyProduct) continue;
    products.push(product.name);
    const contexts = new Set(product.contexts ?? []);
    for (const team of loadConfiguredTeams(root)) {
      for (const repo of loadTargetRepos(root, team)) {
        if (repo.repo !== product.repo) continue;
        for (const context of repo.contexts ?? []) contexts.add(context);
        for (const owned of [...(repo.ownedPaths ?? [])]) {
          const parts = owned.split("/");
          if (parts.length === 5 && parts[0] === "apps" && parts[4] === "**" &&
              ((product.role === "frontend" && parts[2] === "app") || (product.role === "backend" && parts[2] === "src")) &&
              /^[a-z][a-z0-9-]*$/.test(parts[3] ?? "")) {
            contexts.add(parts[3]!);
          }
        }
      }
    }
    for (const file of generateProductRepo(root, contexts.size === 0 ? product : { ...product, contexts: [...contexts] })) {
      files.push(`${product.path ?? `products/${product.name}`}/${file}`);
    }
      const checkout = productCheckoutPath(root, product)
      const teams = loadConfiguredTeams(root)
      const ownershipTeam = teams.find((team) => loadTargetRepos(root, team).some((repo) => repo.repo === product.repo)) ?? teams[0]
      if (ownershipTeam !== undefined) {
        const ownership = loadRepoPathOwnership(root, ownershipTeam, product.repo)
        const declares = ownership.ownedPaths.length > 0 || ownership.sharedPaths.length > 0 || ownership.teamOwners.some((owner) => owner.paths.length > 0)
        if (declares) {
          preparePathOwnership(checkout, ownership)
        }
      }
    const lockProblem = writeProductLockfile(checkout);
    if (lockProblem !== undefined) throw new Error(lockProblem);
  }
  return { products, files };
}
