import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { failingFileContext, inspectCheckout } from "../src/generate.ts";

function writeCheckoutFile(root: string, relativePath: string, content: string): void {
  const path = join(root, relativePath);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content);
}

test("inspectCheckout includes html css and full server.js and skips delivery gate snippets", () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-inspect-176-"));
  try {
    const server = `${"const pad = 1;\n".repeat(280)}function start() {}\nmodule.exports = { start };\n`;
    assert.equal(server.length > 1500, true);
    assert.equal(server.length < 8000, true);
    writeCheckoutFile(checkout, "package.json", `${JSON.stringify({ scripts: { test: "node --test" } }, null, 2)}\n`);
    writeCheckoutFile(checkout, "Dockerfile", "FROM node:22-alpine\nCMD [\"node\", \"server.js\"]\n");
    writeCheckoutFile(checkout, "server.js", server);
    writeCheckoutFile(checkout, "public/index.html", "<!doctype html><html><body><h1>alerts-board</h1></body></html>\n");
    writeCheckoutFile(checkout, "public/style.css", "body { color: #0b1f3f; background: #2bc4b8; }\n");
    writeCheckoutFile(checkout, "lib/load.cjs", "module.exports = { load() { return \"cjs-marker\"; } };\n");
    writeCheckoutFile(checkout, "tests/app.test.js", "const assert = require(\"node:assert/strict\");\nassert.equal(\"alerts-board\", \"alerts-board\");\n");
    writeCheckoutFile(checkout, ".trio-delivery/notes.md", "DELIVERY_SNIPPET_MARKER should stay out of snippets\n");
    writeCheckoutFile(checkout, ".github/workflows/ci.yml", "name: ci\n");
    writeCheckoutFile(checkout, "scripts/trio-product-gate.mjs", "export const GATE_SNIPPET_MARKER = true;\n");
    writeCheckoutFile(checkout, "README.md", "alerts app\n");

    const inspected = inspectCheckout(checkout);
    assert.match(inspected, /## public\/index\.html\n/);
    assert.match(inspected, /alerts-board/);
    assert.match(inspected, /## public\/style\.css\n/);
    assert.match(inspected, /#0b1f3f/);
    assert.match(inspected, /## lib\/load\.cjs\n/);
    assert.match(inspected, /cjs-marker/);
    assert.match(inspected, /## server\.js\n/);
    assert.match(inspected, /module\.exports = \{ start \}/);
    assert.equal(inspected.includes("## .trio-delivery/notes.md\n"), false);
    assert.equal(inspected.includes("DELIVERY_SNIPPET_MARKER"), false);
    assert.equal(inspected.includes("## scripts/trio-product-gate.mjs\n"), false);
    assert.equal(inspected.includes("GATE_SNIPPET_MARKER"), false);
    assert.equal(inspected.includes("## .github/"), false);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("failingFileContext includes pre-existing tests when only server.js was written", () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-failing-176-"));
  try {
    writeCheckoutFile(checkout, "server.js", "module.exports = { start() {} };\n");
    writeCheckoutFile(
      checkout,
      "tests/app.test.js",
      "const assert = require(\"node:assert/strict\");\nassert.equal(typeof start, \"function\", \"PREEXISTING_ASSERTION_MARKER\");\n",
    );
    const context = failingFileContext(checkout, [{ path: "server.js", content: "module.exports = { start() {} };\n" }]);
    assert.match(context, /## server\.js\n/);
    assert.match(context, /## tests\/app\.test\.js\n/);
    assert.match(context, /PREEXISTING_ASSERTION_MARKER/);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});
