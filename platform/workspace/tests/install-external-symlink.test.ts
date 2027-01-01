import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { generateWorkspaceProducts } from "../src/generate-products.ts";
import { runTests } from "../src/generate.ts";

const repoRoot = join(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const generateUrl = pathToFileURL(join(repoRoot, "platform/workspace/src/generate.ts")).href;

function chmodReadOnly(path: string): void {
  const stat = lstatSync(path);
  if (stat.isDirectory()) {
    for (const name of readdirSync(path)) chmodReadOnly(join(path, name));
    chmodSync(path, 0o555);
    return;
  }
  chmodSync(path, (stat.mode & 0o111) === 0 ? 0o444 : 0o555);
}

function chmodBlocked(path: string): boolean {
  try {
    chmodSync(path, lstatSync(path).mode & 0o777);
    return false;
  } catch {
    return true;
  }
}

function installProduct(product: string, frozen: string | undefined): { ok: boolean; out: string } {
  if (frozen === undefined) return runTests(product, "node -e process.exit(0)");
  const script = [
    'import { spawnSync } from "node:child_process";',
    "const frozen = process.env.TRIO_FROZEN;",
    'const bound = spawnSync("mount", ["--bind", frozen, frozen], { encoding: "utf8" });',
    'if (bound.status !== 0) { process.stderr.write(String(bound.stderr ?? "")); process.exit(2); }',
    'const readonly = spawnSync("mount", ["-o", "remount,ro,bind", frozen], { encoding: "utf8" });',
    'if (readonly.status !== 0) { process.stderr.write(String(readonly.stderr ?? "")); process.exit(2); }',
    "const { runTests } = await import(process.env.TRIO_GENERATE);",
    'const result = runTests(process.env.TRIO_PRODUCT, "node -e process.exit(0)");',
    "process.stdout.write(JSON.stringify(result));",
    "process.exit(result.ok ? 0 : 1);",
  ].join("\n");
  const ran = spawnSync(
    "unshare",
    ["-Urm", "--propagation", "unchanged", process.execPath, "--experimental-strip-types", "--input-type=module", "-e", script],
    {
      encoding: "utf8",
      timeout: 180_000,
      env: { ...process.env, TRIO_FROZEN: frozen, TRIO_PRODUCT: product, TRIO_GENERATE: generateUrl },
    },
  );
  assert.equal(ran.status, 0, `${ran.stdout ?? ""}${ran.stderr ?? ""}`);
  return JSON.parse(String(ran.stdout ?? "").trim().split("\n").at(-1) ?? "") as { ok: boolean; out: string };
}

test("a product install succeeds on the first attempt when node_modules links a read-only external package", () => {
  const root = mkdtempSync(join(tmpdir(), "trio-install-link-"));
  const outside = mkdtempSync(join(tmpdir(), "trio-install-outside-"));
  try {
    writeFileSync(
      join(root, "trio.config.yaml"),
      JSON.stringify({
        products: [{ name: "web", repo: "example/web", defaultBranch: "main", role: "frontend", stack: "nextjs", path: "products/web", contexts: ["alpha", "beta"] }],
      }),
    );
    generateWorkspaceProducts(root);
    const product = join(root, "products/web");
    const repoPackage = realpathSync(join(repoRoot, "node_modules", "@playwright", "test"));
    mkdirSync(join(product, "node_modules", "@playwright"), { recursive: true });
    let frozen: string | undefined;
    if (chmodBlocked(join(repoPackage, "cli.js"))) {
      symlinkSync(repoPackage, join(product, "node_modules", "@playwright", "test"), "dir");
    } else {
      frozen = join(outside, "test");
      cpSync(repoPackage, frozen, { recursive: true, dereference: true });
      chmodReadOnly(frozen);
      symlinkSync(frozen, join(product, "node_modules", "@playwright", "test"), "dir");
    }
    const result = installProduct(product, frozen);
    assert.equal(result.ok, true, result.out);
  } finally {
    spawnSync("chmod", ["-R", "u+w", outside]);
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});
