import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { buildConstructorScanner } from "../src/constructor-scan.ts";
import { dynamicBypassProblems } from "../src/check-dynamic.ts";
import { readScanRoots } from "../src/scan-roots.ts";
import { repoRoot } from "../src/repo-root.ts";
import { createTempDir, deleteTempDir } from "../src/temp-dir.ts";

const root = repoRoot(import.meta.url);

function stageCli(repo: string): string {
  const built = buildConstructorScanner();
  const builtDir = join(built, "..");
  writeFileSync(join(repo, "pnpm-workspace.yaml"), "packages:\n  - spikes/runtime\n");
  writeFileSync(join(repo, "package.json"), '{"name":"trio","private":true,"type":"module"}\n');
  const src = join(repo, "spikes/runtime/src");
  mkdirSync(src, { recursive: true });
  writeFileSync(join(src, "scheduler.ts"), "export function nodeSchedule(): void { return; }\n");
  const dest = join(repo, "spikes/runtime/dist/src");
  mkdirSync(dest, { recursive: true });
  for (const name of ["check-timers-cli.js", "check-timers.js", "scheduler.js", "banned-identifiers.js"]) {
    writeFileSync(join(dest, name), readFileSync(join(builtDir, name)));
  }
  symlinkSync(join(root, "node_modules"), join(repo, "spikes/runtime/node_modules"), "dir");
  return join(dest, "check-timers-cli.js");
}

test("a fixture screen may import its own api and another team's public entry", () => {
  const repo = createTempDir("trio-fixture-boundary-");
  try {
    mkdirSync(join(repo, "config"), { recursive: true });
    writeFileSync(join(repo, "config/scan-roots.txt"), "template/fixtures/demo/apps\n");
    const own = join(repo, "template/fixtures/demo/apps/payments/web/src/own.ts");
    const pub = join(repo, "template/fixtures/demo/apps/payments/web/src/public.ts");
    const deep = join(repo, "template/fixtures/demo/apps/payments/web/src/deep.ts");
    const other = join(repo, "template/fixtures/demo/apps/payments/web/src/other.ts");
    mkdirSync(join(own, ".."), { recursive: true });
    writeFileSync(own, 'import { value } from "../../api/src/index.ts";\nexport const used = value;\n');
    writeFileSync(pub, 'import { value } from "../../../orders/api/src/public.ts";\nexport const used = value;\n');
    writeFileSync(deep, 'import { value } from "../../../orders/api/src/index.ts";\nexport const used = value;\n');
    writeFileSync(other, 'import { value } from "../../../orders/api/src/env.ts";\nexport const used = value;\n');
    mkdirSync(join(repo, "template/fixtures/demo/apps/payments/api/src"), { recursive: true });
    mkdirSync(join(repo, "template/fixtures/demo/apps/orders/api/src"), { recursive: true });
    writeFileSync(join(repo, "template/fixtures/demo/apps/payments/api/src/index.ts"), "export const value = 1;\n");
    writeFileSync(join(repo, "template/fixtures/demo/apps/orders/api/src/index.ts"), "export const value = 1;\n");
    writeFileSync(join(repo, "template/fixtures/demo/apps/orders/api/src/public.ts"), "export const value = 1;\n");
    writeFileSync(join(repo, "template/fixtures/demo/apps/orders/api/src/env.ts"), "export const value = 1;\n");
    const problems = dynamicBypassProblems(repo).join("\n");
    assert.match(problems, /other\.ts uses \.\.\/\.\.\/\.\.\/orders\/api\/src\/env\.ts/);
    assert.match(problems, /deep\.ts uses \.\.\/\.\.\/\.\.\/orders\/api\/src\/index\.ts/);
    assert.equal(problems.includes("own.ts uses"), false);
    assert.equal(problems.includes("public.ts uses"), false);
  } finally {
    deleteTempDir(repo);
  }
});

test("the constructor scanner is copied out of dist", () => {
  const scanner = buildConstructorScanner();
  assert.equal(scanner.includes(`${join("dist", "spikes")}`), false);
  assert.equal(existsSync(scanner), true);
  assert.deepEqual(dynamicBypassProblems(root), []);
});

test("the repository scan roots include the demo fixtures", () => {
  const roots = readScanRoots(root);
  assert.ok(roots.includes("apps"));
  assert.ok(roots.includes("template/fixtures/demo/apps"));
  const scan = readFileSync(join(root, "spikes/runtime/tsconfig.scanner.json"), "utf8");
  assert.match(scan, /check-timers\.ts/);
  assert.doesNotMatch(scan, /chief/);
  assert.doesNotMatch(scan, /@google\/adk/);
});

test("adding a scan root catches a constructor planted under that root", () => {
  const repo = createTempDir("trio-scan-add-");
  try {
    mkdirSync(join(repo, "config"), { recursive: true });
    writeFileSync(join(repo, "config/scan-roots.txt"), "custom/other\n");
    const planted = join(repo, "custom/apps/orders/api/src/escape.ts");
    mkdirSync(join(planted, ".."), { recursive: true });
    writeFileSync(planted, "(function () {}).constructor;\n");
    mkdirSync(join(repo, "custom/apps/orders/web/src"), { recursive: true });
    writeFileSync(join(repo, "custom/apps/orders/web/src/ok.ts"), "export const ok = 1;\n");
    assert.doesNotMatch(dynamicBypassProblems(repo).join("\n"), /escape\.ts uses constructor/);
    writeFileSync(join(repo, "config/scan-roots.txt"), "custom/apps\n");
    assert.match(dynamicBypassProblems(repo).join("\n"), /custom\/apps\/orders\/api\/src\/escape\.ts uses constructor/);
  } finally {
    deleteTempDir(repo);
  }
});

test("the imports check and the timer CLI scan a configured root and miss one that was removed", () => {
  const repo = createTempDir("trio-scan-roots-");
  try {
    const cli = stageCli(repo);
    mkdirSync(join(repo, "config"), { recursive: true });
    const listed = "custom/apps\n";
    writeFileSync(join(repo, "config/scan-roots.txt"), listed);
    const planted = join(repo, "custom/apps/orders/api/src/escape.ts");
    mkdirSync(join(planted, ".."), { recursive: true });
    writeFileSync(planted, "(function () {}).constructor;\n");
    mkdirSync(join(repo, "custom/apps/orders/web/src"), { recursive: true });
    writeFileSync(join(repo, "custom/apps/orders/web/src/ok.ts"), "export const ok = 1;\n");
    const ignored = join(repo, "apps/orders/api/src/escape.ts");
    mkdirSync(join(ignored, ".."), { recursive: true });
    writeFileSync(ignored, "(function () {}).constructor;\n");

    const problems = dynamicBypassProblems(repo).join("\n");
    assert.match(problems, /custom\/apps\/orders\/api\/src\/escape\.ts uses constructor/);
    assert.doesNotMatch(problems, /^Fix: apps\/orders\/api\/src\/escape\.ts uses constructor/m);

    const listedRun = spawnSync(process.execPath, [cli], { encoding: "utf8", timeout: 20_000 });
    assert.equal(listedRun.status, 1, listedRun.stderr);
    assert.match(listedRun.stderr ?? "", /orders\/api\/src\/escape\.ts:\d+:\d+ constructor/);

    mkdirSync(join(repo, "custom/other"), { recursive: true });
    writeFileSync(join(repo, "custom/other/ok.ts"), "export const ok = 1;\n");
    writeFileSync(join(repo, "config/scan-roots.txt"), "custom/other\n");
    const dropped = dynamicBypassProblems(repo).join("\n");
    assert.doesNotMatch(dropped, /escape\.ts uses constructor/);
    const droppedRun = spawnSync(process.execPath, [cli], { encoding: "utf8", timeout: 20_000 });
    assert.equal(droppedRun.status, 0, droppedRun.stderr);
  } finally {
    deleteTempDir(repo);
  }
});
