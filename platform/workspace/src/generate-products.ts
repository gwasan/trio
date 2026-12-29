import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { loadConfiguredTeams, loadTargetRepos } from "./config.ts";
import { resolveStackAdapter } from "./adapters/index.ts";
import { attachProductGate } from "./product-gate.ts";
import { loadProductWorkspace, type ProductRepo } from "./product-config.ts";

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
  return written;
}

export function generateWorkspaceProducts(root: string): { readonly products: readonly string[]; readonly files: readonly string[] } {
  const workspace = loadProductWorkspace(root);
  const files: string[] = [];
  const products: string[] = [];
  for (const product of workspace.products) {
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
  }
  return { products, files };
}
