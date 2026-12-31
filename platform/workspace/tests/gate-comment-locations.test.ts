import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { productGateScript } from "../src/product-gate.ts";

function put(dir: string, path: string, text: string): void {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), text);
}

test("comment failures name every file, line and comment", () => {
  const dir = mkdtempSync(join(tmpdir(), "trio-comment-lines-"));
  try {
    put(dir, "package.json", JSON.stringify({ name: "small", private: true, scripts: { start: "node server.mjs" } }));
    put(dir, "scripts/trio-product-gate.mjs", productGateScript("node"));
    put(dir, "src/one.js", "const a = 1;\n// first hidden note\nconst b = 2;\n");
    put(dir, "src/two.js", "const c = 3;\n/* second hidden note */\n");
    const ran = spawnSync(process.execPath, ["scripts/trio-product-gate.mjs"], { cwd: dir, encoding: "utf8", timeout: 30000 });
    const out = String(ran.stdout ?? "") + String(ran.stderr ?? "");
    assert.notEqual(ran.status, 0, out);
    assert.match(out, /src\/one\.js:2 has a comment: \/\/ first hidden note/);
    assert.match(out, /src\/two\.js:2 has a comment: \/\* second hidden note \*\//);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
