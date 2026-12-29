import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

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
    for (const file of generateProductRepo(root, product)) {
      files.push(`${product.path ?? `products/${product.name}`}/${file}`);
    }
  }
  return { products, files };
}
