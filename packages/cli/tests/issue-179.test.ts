import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { main } from "../src/cli.ts";
import { parseInitRequest } from "../src/init.ts";

test("trio init accepts dual frontend and backend repos", () => {
  const request = parseInitRequest([
    "app",
    "--teams",
    "product",
    "--frontend-repo",
    "example/web",
    "--backend-repo",
    "example/api",
  ]);
  assert.equal(request.frontendRepo, "example/web");
  assert.equal(request.backendRepo, "example/api");
  assert.deepEqual(request.teams, ["product"]);
});

test("trio generate writes Next.js and NestJS product monorepos", async () => {
  const dir = mkdtempSync(join(tmpdir(), "trio-179-cli-generate-"));
  try {
    writeFileSync(
      join(dir, "trio.config.yaml"),
      `products:
  - name: web
    repo: example/web
    role: frontend
    stack: nextjs
    path: products/web
  - name: api
    repo: example/api
    role: backend
    stack: nestjs
    path: products/api
`,
    );
    assert.equal(await main(["generate", "--dir", dir]), 0);
    assert.equal(readFileSync(join(dir, "products/web/next.config.js"), "utf8").includes("reactStrictMode"), true);
    assert.equal(readFileSync(join(dir, "products/api/nest-cli.json"), "utf8").includes("sourceRoot"), true);
    assert.equal(readFileSync(join(dir, "products/web/scripts/trio-product-gate.mjs"), "utf8").includes("360"), true);
    assert.equal(readFileSync(join(dir, "products/api/scripts/trio-product-gate.mjs"), "utf8").includes("OpenAPI document or DTO schema"), true);
    assert.equal(readFileSync(join(dir, "products/web/package.json"), "utf8").includes("process.exit(0)"), false);
    assert.equal(readFileSync(join(dir, "products/api/package.json"), "utf8").includes("next build") || readFileSync(join(dir, "products/web/package.json"), "utf8").includes("next build"), true);
    assert.equal(readFileSync(join(dir, "products/api/package.json"), "utf8").includes("nest build"), true);
    assert.equal(readFileSync(join(dir, "products/web/scripts/trio-product-gate.mjs"), "utf8").includes("docker build"), true);
    for (const name of ["web", "api"]) {
      const ignore = readFileSync(join(dir, "products", name, ".gitignore"), "utf8");
      assert.equal(ignore.includes("node_modules/"), true);
      assert.equal(ignore.includes(".next/"), true);
      assert.equal(ignore.includes("dist/"), true);
      assert.equal(ignore.includes("next-env.d.ts"), true);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
