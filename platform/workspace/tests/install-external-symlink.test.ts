import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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

function treeSnapshot(root: string): Record<string, { mode: number; mtimeMs: number; digest: string }> {
  const snapshot: Record<string, { mode: number; mtimeMs: number; digest: string }> = {};
  const visit = (path: string, rel: string): void => {
    const stat = lstatSync(path);
    if (stat.isDirectory()) {
      for (const name of readdirSync(path)) visit(join(path, name), rel === "" ? name : rel + "/" + name);
      return;
    }
    if (!stat.isFile()) return;
    snapshot[rel] = {
      mode: stat.mode,
      mtimeMs: stat.mtimeMs,
      digest: createHash("sha256").update(readFileSync(path)).digest("hex"),
    };
  };
  visit(root, "");
  return snapshot;
}

function prepareProduct(): { root: string; product: string; app: string; outside: string; frozen: string } {
  const root = mkdtempSync(join(tmpdir(), "trio-install-link-"));
  const outside = mkdtempSync(join(tmpdir(), "trio-install-outside-"));
  writeFileSync(
    join(root, "trio.config.yaml"),
    JSON.stringify({
      products: [{ name: "web", repo: "example/web", defaultBranch: "main", role: "frontend", stack: "nextjs", path: "products/web", contexts: ["alpha", "beta"] }],
    }),
  );
  generateWorkspaceProducts(root);
  const product = join(root, "products/web");
  const app = join(product, "apps/web");
  const frozen = join(outside, "test");
  cpSync(realpathSync(join(repoRoot, "node_modules", "@playwright", "test")), frozen, { recursive: true, dereference: true });
  for (const dir of [product, app]) {
    mkdirSync(join(dir, "node_modules", "@playwright"), { recursive: true });
    symlinkSync(frozen, join(dir, "node_modules", "@playwright", "test"), "dir");
  }
  return { root, product, app, outside, frozen };
}

function cleanup(root: string, outside: string): void {
  spawnSync("chmod", ["-R", "u+w", outside]);
  rmSync(root, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
}

function pointsOutside(product: string, entry: string): boolean {
  try {
    if (!lstatSync(entry).isSymbolicLink()) return false;
  } catch {
    return false;
  }
  const resolved = realpathSync(entry);
  const base = realpathSync(product);
  return resolved !== base && !resolved.startsWith(base + "/");
}

function assertInstallLeftExternalAlone(prepared: { product: string; app: string; frozen: string }, before: Record<string, { mode: number; mtimeMs: number; digest: string }>): void {
  assert.deepEqual(treeSnapshot(prepared.frozen), before);
  for (const entry of [join(prepared.product, "node_modules", "@playwright", "test"), join(prepared.app, "node_modules", "@playwright", "test")]) {
    assert.equal(pointsOutside(prepared.product, entry), false);
  }
}

function userNamespaceMountSupported(): boolean {
  const probe = spawnSync("unshare", ["-Urm", "--propagation", "unchanged", "true"], { encoding: "utf8" });
  return probe.status === 0;
}

test("a product install does not write through an external package symlink", () => {
  const prepared = prepareProduct();
  try {
    const before = treeSnapshot(prepared.frozen);
    const result = runTests(prepared.product, "node -e process.exit(0)");
    assert.equal(result.ok, true, result.out);
    assertInstallLeftExternalAlone(prepared, before);
  } finally {
    cleanup(prepared.root, prepared.outside);
  }
});

test("a product install succeeds when an external package symlink is on a read-only mount", (t) => {
  if (!userNamespaceMountSupported()) {
    t.skip("user namespaces are not available, so the read-only remount case cannot run");
    return;
  }
  const prepared = prepareProduct();
  try {
    chmodReadOnly(prepared.frozen);
    const before = treeSnapshot(prepared.frozen);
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
        env: { ...process.env, TRIO_FROZEN: prepared.frozen, TRIO_PRODUCT: prepared.product, TRIO_GENERATE: generateUrl },
      },
    );
    assert.equal(ran.status, 0, `${ran.stdout ?? ""}${ran.stderr ?? ""}`);
    const result = JSON.parse(String(ran.stdout ?? "").trim().split("\n").at(-1) ?? "") as { ok: boolean; out: string };
    assert.equal(result.ok, true, result.out);
    assertInstallLeftExternalAlone(prepared, before);
  } finally {
    cleanup(prepared.root, prepared.outside);
  }
});
