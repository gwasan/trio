import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { runTests } from "../src/generate.ts";
import { productGateScript } from "../src/product-gate.ts";

function writeLocalPackage(root: string, name: string): void {
  mkdirSync(join(root, "vendor", name), { recursive: true });
  writeFileSync(join(root, "vendor", name, "package.json"), `${JSON.stringify({ name, version: "1.0.0", main: "index.js" })}\n`);
  writeFileSync(join(root, "vendor", name, "index.js"), "module.exports = { ready: true };\n");
}

function recordEnv(file: string): string {
  return `node -e "require('node:fs').writeFileSync('${file}', process.env.NODE_ENV === undefined ? 'unset' : process.env.NODE_ENV)"`;
}

function withNodeEnv(value: string, body: () => void): void {
  const saved = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = value;
    body();
  } finally {
    if (saved === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = saved;
  }
}

for (const portalNodeEnv of ["production", "development"]) {
  test(`product build and tests run with NODE_ENV unset when the portal runs with NODE_ENV=${portalNodeEnv}`, () => {
    const checkout = mkdtempSync(join(tmpdir(), "trio-232-env-"));
    try {
      writeLocalPackage(checkout, "probe");
      writeFileSync(
        join(checkout, "package.json"),
        `${JSON.stringify({
          name: "probe-app",
          scripts: {
            preinstall: recordEnv("install-env.txt"),
            build: `${recordEnv("build-env.txt")}; node -e "if (process.env.NODE_ENV === 'development') process.exit(1)"`,
            test: `${recordEnv("test-env.txt")}; node -e "if (process.env.NODE_ENV === 'development') process.exit(1)"`,
          },
          devDependencies: { probe: "file:./vendor/probe" },
        })}\n`,
      );
      withNodeEnv(portalNodeEnv, () => {
        const result = runTests(checkout, "npm test");
        assert.equal(result.ok, true, result.out);
      });
      assert.equal(existsSync(join(checkout, "node_modules/probe/index.js")), true);
      assert.equal(readFileSync(join(checkout, "install-env.txt"), "utf8"), "development");
      assert.equal(readFileSync(join(checkout, "build-env.txt"), "utf8"), "unset");
      assert.equal(readFileSync(join(checkout, "test-env.txt"), "utf8"), "unset");
    } finally {
      rmSync(checkout, { recursive: true, force: true });
    }
  });
}

test("generated product gate runs npm run build with NODE_ENV unset", () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-232-gate-"));
  try {
    writeFileSync(
      join(checkout, "package.json"),
      `${JSON.stringify({
        name: "probe-app",
        scripts: {
          build: `${recordEnv("build-env.txt")}; node -e "if (process.env.NODE_ENV === 'development') process.exit(1)"`,
        },
      })}\n`,
    );
    writeFileSync(
      join(checkout, "Dockerfile"),
      'FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nUSER node\nHEALTHCHECK CMD true\nCMD ["node", "server.js"]\n',
    );
    mkdirSync(join(checkout, "scripts"));
    writeFileSync(join(checkout, "scripts/trio-product-gate.mjs"), productGateScript("node"));
    const ran = spawnSync("node", ["scripts/trio-product-gate.mjs"], {
      cwd: checkout,
      encoding: "utf8",
      timeout: 110_000,
      env: { ...process.env, NODE_ENV: "development" },
    });
    assert.equal(readFileSync(join(checkout, "build-env.txt"), "utf8"), "unset", `${ran.stdout}\n${ran.stderr}`);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});
