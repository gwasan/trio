import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { attachProductGate } from "../src/product-gate.ts";
import { ensurePlaywrightIgnored } from "../src/scaffold-prepare.ts";
import { recordedCheckout, recordedCommits, recordedReport } from "./recorded-baseline.ts";

const recorded = recordedCheckout(recordedCommits.prepared5);

test("ignored Playwright reports do not fail the gate, while tracked or unignored HTML still does", () => {
  const dir = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "trio-playwright-ignore-"));
  const git = (...args: string[]) => spawnSync("git", args, { cwd: dir, encoding: "utf8" });
  try {
    git("init", "-q");
    cpSync(join(recorded, ".gitignore"), join(dir, ".gitignore"));
    for (const folder of ["playwright-report", "test-results", "blob-report"]) {
      mkdirSync(join(dir, "apps/truecontact-web", folder), { recursive: true });
      cpSync(recordedReport, join(dir, "apps/truecontact-web", folder, "index.html"));
    }
    attachProductGate(dir, "node");
    const source = readFileSync(join(dir, "scripts/trio-product-gate.mjs"), "utf8");
    const walkStart = source.indexOf("function walk(dir, files)");
    const walkEnd = source.indexOf("function commentAllowed(", walkStart);
    const listWalk = source.indexOf("walk(root, files);");
    const listStart = source.lastIndexOf("const files = [];", listWalk);
    const listEnd = source.indexOf("for (const file of files) {", listStart);
    let rule = -1;
    for (const m of source.matchAll(/is missing the mobile viewport meta tag/g)) {
      const at = m.index ?? 0;
      if (source.slice(Math.max(0, at - 120), at).includes("relative(root, file)")) rule = at;
    }
    const htmlStart = source.lastIndexOf("for (const file of files) {", rule);
    const htmlEnd = source.indexOf("const charterPath", htmlStart);
    assert.ok(walkStart >= 0 && walkEnd > walkStart && listStart >= 0 && listEnd > listStart && htmlStart >= 0 && htmlEnd > htmlStart);
    const script = [
      'import { spawnSync } from "node:child_process";',
      'import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";',
      'import { join, relative } from "node:path";',
      'const root = process.cwd();',
      'function fail(message) { console.error(message); process.exit(1); }',
      source.slice(walkStart, walkEnd),
      source.slice(listStart, listEnd),
      source.slice(htmlStart, htmlEnd),
    ].join(String.fromCharCode(10));
    const scriptPath = dir + "-scan.mjs";
    writeFileSync(scriptPath, script);
    const scan = () => {
      const ran = spawnSync(process.execPath, [scriptPath], { cwd: dir, encoding: "utf8", timeout: 60000 });
      return { status: ran.status, out: String(ran.stdout) + String(ran.stderr) };
    };
    try {
      const initial = scan();
      assert.equal(initial.status, 1, initial.out);
      assert.match(initial.out, /is missing the mobile viewport meta tag/);
      ensurePlaywrightIgnored(dir);
      for (const path of ["apps/truecontact-web/playwright-report/index.html", "apps/truecontact-web/test-results/index.html", "apps/truecontact-web/blob-report/index.html", "playwright/.cache/a"]) {
        assert.equal(git("check-ignore", "-q", path).status, 0, path);
      }
      const ignored = scan();
      assert.equal(ignored.status, 0, ignored.out);
      git("add", "-f", "apps/truecontact-web/playwright-report/index.html");
      const tracked = scan();
      assert.equal(tracked.status, 1, tracked.out);
      assert.match(tracked.out, /playwright-report\/index.html is missing the mobile viewport meta tag/);
      git("reset", "-q");
      writeFileSync(join(dir, "product.html"), "<html><body>product</body></html>");
      const untracked = scan();
      assert.equal(untracked.status, 1, untracked.out);
      assert.match(untracked.out, /product.html is missing the mobile viewport meta tag/);
    } finally {
      rmSync(scriptPath, { force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

