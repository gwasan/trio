import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { productGateScript } from "../src/product-gate.ts";

const baseline = process.env.TRIO_GATE_BASELINE ?? "/workspace/trio-v052-work/e2e-single/premise/prepared8";
const ownership = process.env.TRIO_GATE_OWNERSHIP ?? "/workspace/trio-v052-work/e2e-single/final-run/diagnosis-shell-4/checkout/.trio/path-ownership.json";

test("generated gate reports ownership without crashing when the gate file differs from main", {
  skip: existsSync(baseline) && existsSync(ownership) ? false : "Needs the 8c914bb baseline and its path ownership file.",
  timeout: 120000,
}, () => {
  const dir = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "trio-gate-ownership-"));
  try {
    assert.equal(spawnSync("git", ["clone", "-q", baseline, dir]).status, 0);
    cpSync(ownership, join(dir, ".trio/path-ownership.json"));
    const path = join(dir, "scripts/trio-product-gate.mjs");
    writeFileSync(path, productGateScript("nextjs"));
    assert.notEqual(readFileSync(path, "utf8"), readFileSync(join(baseline, "scripts/trio-product-gate.mjs"), "utf8"));
    const generated = readFileSync(path, "utf8");
    const start = generated.indexOf("const { pathOwnershipProblems } = (() => {");
    const end = generated.indexOf("return { pathOwnershipProblems };\n})();", start);
    assert.ok(start >= 0);
    const end2 = generated.indexOf("})();", generated.indexOf("return { pathOwnershipProblems };", start));
    assert.ok(end2 > start);
    const harness = [
      'import { createHash } from "node:crypto";',
      'import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";',
      'import { spawnSync } from "node:child_process";',
      'import { dirname, join } from "node:path";',
      "const root = process.cwd();",
      generated.slice(start, end2 + 5),
      "console.log(JSON.stringify(pathOwnershipProblems(root, ['scripts/trio-product-gate.mjs'], 'truecontact')));",
    ].join(String.fromCharCode(10));
    const probe = join(dir, "..", dir.split("/").pop() + ".mjs");
    writeFileSync(probe, harness);
    try {
      const result = spawnSync(process.execPath, [probe], { cwd: dir, encoding: "utf8", env: { ...process.env, TRIO_TEAMS: "truecontact", TRIO_TEAM: "truecontact" } });
      assert.equal(result.status, 0, String(result.stdout) + String(result.stderr));
      assert.deepEqual(JSON.parse(String(result.stdout).trim()), []);
      writeFileSync(path, generated + String.fromCharCode(10) + "const tampered = true;");
      const tampered = spawnSync(process.execPath, [path], { cwd: dir, encoding: "utf8", timeout: 60000, env: { ...process.env, TRIO_TEAMS: "truecontact", TRIO_TEAM: "truecontact" } });
      assert.notEqual(tampered.status, 0);
      assert.match(String(tampered.stdout) + String(tampered.stderr), /The AI builder must not modify or delete the Trio gate file/);
    } finally {
      rmSync(probe, { force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
