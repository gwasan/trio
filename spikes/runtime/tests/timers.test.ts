import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { ALLOWED_FILE, ALLOWED_PACKAGES, SCHEDULER_BUILTINS, findTimerUses, scanConstructorSources, scanTimerSources } from "../src/check-timers.js";

const fixtureDir = fileURLToPath(new URL("../../tests/fixtures/timers/", import.meta.url));
const srcDir = fileURLToPath(new URL("../../src/", import.meta.url));

function fixture(name: string): string {
  return readFileSync(path.join(fixtureDir, name), "utf8");
}

function texts(name: string): string[] {
  return findTimerUses(fixture(name), name).map((hit) => hit.text);
}

test("an aliased timer is rejected", () => {
  const found = texts("alias.ts");
  assert.ok(found.includes("setTimeout"), found.join(", "));
  assert.ok(found.includes("node:timers"), found.join(", "));
});

test("a timer passed as a reference is rejected", () => {
  const found = texts("reference.ts");
  assert.ok(found.includes("setTimeout"), found.join(", "));
});

test("timers/promises is rejected", () => {
  const found = texts("timers-promises.ts");
  assert.ok(found.includes("timers/promises"), found.join(", "));
  assert.ok(found.includes("node:timers/promises"), found.join(", "));
});

test("setImmediate is rejected", () => {
  const found = texts("set-immediate.ts");
  assert.ok(found.includes("setImmediate"), found.join(", "));
});

test("process.nextTick and bracket access are rejected", () => {
  const found = texts("next-tick.ts");
  assert.ok(found.includes("nextTick") || found.includes("process.nextTick"), found.join(", "));
  assert.ok(found.includes('["nextTick"]'), found.join(", "));
});

test("queueMicrotask is rejected", () => {
  const found = texts("queue-microtask.ts");
  assert.ok(found.includes("queueMicrotask"), found.join(", "));
});

test("a computed globalThis bracket is rejected", () => {
  const found = texts("computed-plus.ts");
  assert.ok(found.includes("globalThis"), found.join(", "));
});

test("a computed globalThis template bracket is rejected", () => {
  const found = texts("computed-template.ts");
  assert.ok(found.includes("globalThis"), found.join(", "));
});

test("a cast globalThis concatenation is rejected", () => {
  const found = texts("cast-plus.ts");
  assert.ok(found.includes("globalThis"), found.join(", "));
});

test("a cast globalThis template is rejected", () => {
  const found = texts("cast-template.ts");
  assert.ok(found.includes("globalThis"), found.join(", "));
});

test("a cast globalThis key is rejected", () => {
  const found = texts("cast-key.ts");
  assert.ok(found.includes("globalThis"), found.join(", "));
});

test("an alias of globalThis is rejected", () => {
  const found = texts("alias-global.ts");
  assert.ok(found.includes("globalThis"), found.join(", "));
});

test("a cast process bracket is rejected", () => {
  const found = texts("cast-process.ts");
  assert.ok(found.includes("process"), found.join(", "));
});

test("importing node:process is rejected", () => {
  const found = texts("import-proc.ts");
  assert.ok(found.includes("node:process"), found.join(", "));
  const inScheduler = findTimerUses(fixture("import-proc.ts"), ALLOWED_FILE).map((hit) => hit.text);
  assert.ok(inScheduler.includes("node:process"), inScheduler.join(", "));
  const equals = findTimerUses('import proc = require("node:process");\n', "github.ts").map((hit) => hit.text);
  assert.ok(equals.includes("node:process"), equals.join(", "));
});

test("a namespace import of process is rejected", () => {
  const found = texts("import-process-ns.ts");
  assert.ok(found.includes("process"), found.join(", "));
});

test("require of node:process is rejected", () => {
  const found = texts("require-proc.ts");
  assert.ok(found.includes("require"), found.join(", "));
  assert.ok(found.includes("node:process"), found.join(", "));
});

test("re-exporting from node:process is rejected", () => {
  const found = texts("export-next-tick.ts");
  assert.ok(found.includes("node:process"), found.join(", "));
});

test("a package that src does not use is rejected", () => {
  const found = texts("import-unlisted.ts");
  assert.ok(found.includes("not-a-runtime-package"), found.join(", "));
});

test("require and createRequire are rejected", () => {
  const called = findTimerUses('require("typescript");\n', "github.ts").map((hit) => hit.text);
  assert.ok(called.includes("require"), called.join(", "));
  const loaded = findTimerUses('import { createRequire } from "node:module";\n', ALLOWED_FILE).map((hit) => hit.text);
  assert.ok(loaded.includes("createRequire"), loaded.join(", "));
  assert.ok(loaded.includes("node:module"), loaded.join(", "));
});

test("node built-ins outside the two allow-lists are rejected", () => {
  assert.deepEqual(
    [...SCHEDULER_BUILTINS],
    ["node:child_process", "node:crypto", "node:fs", "node:http", "node:net", "node:path", "node:sqlite", "node:url"],
  );
  for (const spec of ALLOWED_PACKAGES) assert.equal(spec.startsWith("node:"), false);
  const blocked = [
    "node:vm",
    "node:worker_threads",
    "node:module",
    "node:timers",
    "node:process",
    "node:fs/promises",
    "fs",
    "vm",
    "worker_threads",
    "child_process",
    "module",
    "timers",
    "process",
  ];
  for (const spec of blocked) {
    assert.equal((ALLOWED_PACKAGES as readonly string[]).includes(spec), false);
    assert.equal((SCHEDULER_BUILTINS as readonly string[]).includes(spec), false);
    for (const fileName of ["github.ts", ALLOWED_FILE]) {
      const found = findTimerUses(`import builtin from ${JSON.stringify(spec)};\n`, fileName).map((hit) => hit.text);
      assert.ok(found.includes(spec), `${fileName} ${spec} ${found.join(", ")}`);
    }
  }
  const outside = findTimerUses('import { readFileSync } from "node:fs";\n', "github.ts").map((hit) => hit.text);
  assert.ok(outside.includes("node:fs"), outside.join(", "));
  const inside = findTimerUses('import { readFileSync } from "node:fs";\n', ALLOWED_FILE).map((hit) => hit.text);
  assert.deepEqual(inside, []);
  const outsideChild = findTimerUses('import { spawn } from "node:child_process";\n', "github.ts").map((hit) => hit.text);
  assert.ok(outsideChild.includes("node:child_process"), outsideChild.join(", "));
  const insideChild = findTimerUses('import { spawn } from "node:child_process";\n', ALLOWED_FILE).map((hit) => hit.text);
  assert.deepEqual(insideChild, []);
});

test("a relative import that leaves src is rejected", () => {
  const escape = findTimerUses('import outside from "../outside.js";\n', "github.ts").map((hit) => hit.text);
  assert.ok(escape.includes("../outside.js"), escape.join(", "));
  const nested = findTimerUses('import outside from "../../outside.js";\n', "chief/runtime.ts").map((hit) => hit.text);
  assert.ok(nested.includes("../../outside.js"), nested.join(", "));
  const local = findTimerUses('import { Trigger } from "./state-machine.js";\n', "github.ts").map((hit) => hit.text);
  assert.deepEqual(local, []);
});

test("a second file referencing globalThis is rejected", () => {
  const root = mkdtempSync(path.join(tmpdir(), "trio-globals-"));
  writeFileSync(
    path.join(root, ALLOWED_FILE),
    "export function nodeSchedule(): void { globalThis.setTimeout(() => undefined, 0); }\n",
    "utf8",
  );
  writeFileSync(path.join(root, "github.ts"), "const hidden = globalThis;\n", "utf8");
  const hits = scanTimerSources(root);
  assert.ok(hits.some((hit) => hit.file === "github.ts" && hit.text === "globalThis"));
  assert.equal(
    hits.some((hit) => hit.file === ALLOWED_FILE && hit.text === "globalThis"),
    false,
  );
});

test("a computed constructor key is rejected and an ordinary index is not", () => {
  const word = "constructor";
  const lines = ["declare const obj: any;"];
  for (let split = 1; split < word.length; split += 1) {
    const name = `key${split}`;
    lines.push(`const ${name} = ${JSON.stringify(word.slice(0, split))} + ${JSON.stringify(word.slice(split))};`);
    lines.push(`obj[${name}];`);
    lines.push(`obj[${JSON.stringify(word.slice(0, split))} + ${JSON.stringify(word.slice(split))}];`);
  }
  lines.push('const renamed = "constructor";', "obj[renamed];");
  const root = mkdtempSync(path.join(tmpdir(), "trio-ctor-key-"));
  writeFileSync(path.join(root, "escape.ts"), `${lines.join("\n")}\n`, "utf8");
  writeFileSync(
    path.join(root, "items.ts"),
    "declare const items: string[];\ndeclare const i: number;\nexport const value = items[i];\n",
    "utf8",
  );
  const hits = scanConstructorSources(root);
  const constructors = hits.filter((hit) => hit.file === "escape.ts" && hit.text === "constructor");
  assert.ok(constructors.length >= (word.length - 1) * 2 + 1, hits.map((hit) => hit.text).join(", "));
  assert.equal(
    hits.some((hit) => hit.file === "items.ts"),
    false,
  );
});

test("a constructor property reaches Function and is rejected", () => {
  const found = texts("constructor-access.ts");
  assert.ok(found.includes("constructor"), found.join(", "));
  const named = findTimerUses('const hidden = (function () {})["constructor"];\n', "github.ts").map((hit) => hit.text);
  assert.ok(named.includes("constructor"), named.join(", "));
  const method = findTimerUses("export class Box { constructor() { return; } }\n", "github.ts").map((hit) => hit.text);
  assert.deepEqual(method, []);
  const root = mkdtempSync(path.join(tmpdir(), "trio-constructor-"));
  writeFileSync(path.join(root, "box.ts"), "export class Box { constructor() { return; } }\n", "utf8");
  writeFileSync(path.join(root, "escape.ts"), "(function () {}).constructor;\n", "utf8");
  const hits = scanConstructorSources(root);
  assert.deepEqual(
    hits.map((hit) => hit.file),
    ["escape.ts"],
  );
});

test("a computed element access is rejected", () => {
  const found = texts("computed-key.ts");
  assert.ok(found.includes("non-literal"), found.join(", "));
  const literal = findTimerUses('declare const sys: any;\nsys["Function"];\n', "github.ts").map((hit) => hit.text);
  assert.ok(literal.includes("Function"), literal.join(", "));
  const inScheduler = findTimerUses('declare const key: string;\n(0 as any)[key];\n', ALLOWED_FILE).map((hit) => hit.text);
  assert.equal(inScheduler.includes("non-literal"), false, inScheduler.join(", "));
});

test("indirect eval is rejected", () => {
  const found = texts("indirect-eval.ts");
  assert.ok(found.includes("eval"), found.join(", "));
  const constructed = findTimerUses('new Function("setTimeout")', "constructed.ts").map((hit) => hit.text);
  assert.ok(constructed.includes("Function"), constructed.join(", "));
});

test("setTimeout is allowed only inside nodeSchedule in scheduler.ts", () => {
  const body = "export function nodeSchedule(): void { setTimeout(() => undefined, 0); }\nsetInterval(() => undefined, 0);\n";
  const allowed = findTimerUses(body, "scheduler.ts").map((hit) => hit.text);
  assert.equal(allowed.includes("setTimeout"), false);
  assert.ok(allowed.includes("setInterval"));
  const elsewhere = findTimerUses(body, "github.ts").map((hit) => hit.text);
  assert.ok(elsewhere.includes("setTimeout"));
  assert.ok(elsewhere.includes("setInterval"));
});

test("a second nodeSchedule is rejected", () => {
  const root = mkdtempSync(path.join(tmpdir(), "trio-timers-"));
  writeFileSync(
    path.join(root, "scheduler.ts"),
    "export function nodeSchedule(): void { setTimeout(() => undefined, 0); }\nexport function nodeSchedule(): void { setTimeout(() => undefined, 0); }\n",
    "utf8",
  );
  const hits = scanTimerSources(root);
  assert.ok(hits.some((hit) => hit.text.includes("found 2")));
});

test("the runtime source has no timer except nodeSchedule", () => {
  assert.deepEqual(scanTimerSources(srcDir), []);
});

const builtCliDir = fileURLToPath(new URL("../src/", import.meta.url));
const runtimeModules = fileURLToPath(new URL("../../node_modules", import.meta.url));

function stageCliRepo(root: string): string {
  writeFileSync(path.join(root, "pnpm-workspace.yaml"), "packages:\n  - spikes/runtime\n", "utf8");
  writeFileSync(path.join(root, "package.json"), '{"name":"trio","private":true,"type":"module"}\n', "utf8");
  const src = path.join(root, "spikes/runtime/src");
  mkdirSync(src, { recursive: true });
  writeFileSync(path.join(src, "scheduler.ts"), "export function nodeSchedule(): void { return; }\n", "utf8");
  const dest = path.join(root, "spikes/runtime/dist/src");
  mkdirSync(dest, { recursive: true });
  for (const name of ["check-timers-cli.js", "check-timers.js", "scheduler.js", "banned-identifiers.js"]) {
    cpSync(path.join(builtCliDir, name), path.join(dest, name));
  }
  symlinkSync(runtimeModules, path.join(root, "spikes/runtime/node_modules"), "dir");
  return path.join(dest, "check-timers-cli.js");
}

test("the built CLI rejects a constructor planted in apis and screens", () => {
  const root = mkdtempSync(path.join(tmpdir(), "trio-cli-"));
  try {
    const cli = stageCliRepo(root);
    const planted = [
      ["apis/payments/api-escape.ts", "(function () {}).constructor;\n"],
      ["apis/payments/api-escape.tsx", "(function () {}).constructor;\n"],
      ["screens/payments/screen-escape.ts", "(function () {}).constructor;\n"],
      ["screens/payments/screen-escape.tsx", "(function () {}).constructor;\n"],
    ];
    for (const [relative, source] of planted) {
      const file = path.join(root, relative);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, source, "utf8");
    }
    const result = spawnSync(process.execPath, [cli], { encoding: "utf8", timeout: 20_000 });
    assert.equal(result.status, 1, result.stderr);
    for (const [relative] of planted) {
      const name = path.basename(relative);
      assert.match(result.stderr ?? "", new RegExp(`${name}:`), result.stderr);
    }
    assert.match(result.stderr ?? "", /constructor/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the built CLI exits 1 when a scan root is missing or empty", () => {
  const missing = mkdtempSync(path.join(tmpdir(), "trio-cli-missing-"));
  try {
    const cli = stageCliRepo(missing);
    mkdirSync(path.join(missing, "screens/payments"), { recursive: true });
    writeFileSync(path.join(missing, "screens/payments/ok.ts"), "export const ok = 1;\n", "utf8");
    const result = spawnSync(process.execPath, [cli], { encoding: "utf8", timeout: 20_000 });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr ?? "", new RegExp(`scan root does not exist: ${path.join(missing, "apis")}`), result.stderr);
  } finally {
    rmSync(missing, { recursive: true, force: true });
  }

  const empty = mkdtempSync(path.join(tmpdir(), "trio-cli-empty-"));
  try {
    const cli = stageCliRepo(empty);
    mkdirSync(path.join(empty, "apis"), { recursive: true });
    mkdirSync(path.join(empty, "screens/payments"), { recursive: true });
    writeFileSync(path.join(empty, "screens/payments/ok.ts"), "export const ok = 1;\n", "utf8");
    const result = spawnSync(process.execPath, [cli], { encoding: "utf8", timeout: 20_000 });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr ?? "", new RegExp(`scan root contains no files: ${path.join(empty, "apis")}`), result.stderr);
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
});

test("Reflect is rejected", () => {
  const found = texts("reflect-get.ts");
  assert.ok(found.includes("Reflect"), found.join(", "));
  const inScheduler = findTimerUses('Reflect.get(function () {}, "constructor");\n', ALLOWED_FILE).map((hit) => hit.text);
  assert.ok(inScheduler.includes("Reflect"), inScheduler.join(", "));
  const root = mkdtempSync(path.join(tmpdir(), "trio-reflect-"));
  try {
    writeFileSync(path.join(root, "escape.ts"), 'Reflect.get(function () {}, "constructor");\n', "utf8");
    const hits = scanConstructorSources(root).map((hit) => hit.text);
    assert.ok(hits.includes("Reflect"), hits.join(", "));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a destructured constructor and a reassigned let key are rejected", () => {
  const destructured = findTimerUses("const { constructor: c } = obj;\n", "escape.ts").map((hit) => hit.text);
  assert.ok(destructured.includes("constructor"), destructured.join(", "));
  const computed = findTimerUses('const key = "constructor";\nconst { [key]: c } = obj;\n', "escape.ts").map((hit) => hit.text);
  assert.ok(computed.includes("constructor"), computed.join(", "));
  const reassigned = findTimerUses('let k = "safe";\nk = "constructor";\nf[k];\n', "escape.ts").map((hit) => hit.text);
  assert.ok(reassigned.includes("constructor"), reassigned.join(", "));
  const safe = findTimerUses('let k = "safe";\nf[k];\n', "escape.ts").map((hit) => hit.text);
  assert.equal(safe.includes("constructor"), false, safe.join(", "));
});

test("configured scan roots are scanned and a root left out of the config is not", () => {
  const repo = mkdtempSync(path.join(tmpdir(), "trio-cli-roots-"));
  try {
    const cli = stageCliRepo(repo);
    mkdirSync(path.join(repo, "config"), { recursive: true });
    writeFileSync(
      path.join(repo, "config/scan-roots.txt"),
      "custom/apis\ncustom/screens\n",
      "utf8",
    );
    const planted = path.join(repo, "custom/apis/orders/escape.ts");
    mkdirSync(path.dirname(planted), { recursive: true });
    writeFileSync(planted, "(function () {}).constructor;\n", "utf8");
    mkdirSync(path.join(repo, "custom/screens/orders"), { recursive: true });
    writeFileSync(path.join(repo, "custom/screens/orders/ok.ts"), "export const ok = 1;\n", "utf8");
    const ignored = path.join(repo, "apis/orders/escape.ts");
    mkdirSync(path.dirname(ignored), { recursive: true });
    writeFileSync(ignored, "(function () {}).constructor;\n", "utf8");
    const listed = spawnSync(process.execPath, [cli], { encoding: "utf8", timeout: 20_000 });
    assert.equal(listed.status, 1, listed.stderr);
    assert.match(listed.stderr ?? "", /escape\.ts:\d+:\d+ constructor/);
    writeFileSync(path.join(repo, "config/scan-roots.txt"), "custom/screens\n", "utf8");
    const dropped = spawnSync(process.execPath, [cli], { encoding: "utf8", timeout: 20_000 });
    assert.equal(dropped.status, 0, dropped.stderr);
    assert.doesNotMatch(dropped.stderr ?? "", /constructor/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("property descriptor access is rejected", () => {
  const descriptor = findTimerUses("Object.getOwnPropertyDescriptor(function () {}, \"constructor\");\n", "github.ts").map(
    (hit) => hit.text,
  );
  assert.ok(descriptor.includes("getOwnPropertyDescriptor"), descriptor.join(", "));
  const descriptors = findTimerUses("Object.getOwnPropertyDescriptors(function () {});\n", "github.ts").map((hit) => hit.text);
  assert.ok(descriptors.includes("getOwnPropertyDescriptors"), descriptors.join(", "));
  const prototype = findTimerUses("Object.getPrototypeOf(function () {});\n", "github.ts").map((hit) => hit.text);
  assert.ok(prototype.includes("getPrototypeOf"), prototype.join(", "));
  const root = mkdtempSync(path.join(tmpdir(), "trio-descriptor-"));
  try {
    writeFileSync(path.join(root, "escape.ts"), "Object.getPrototypeOf(function () {});\n", "utf8");
    const hits = scanConstructorSources(root).map((hit) => hit.text);
    assert.ok(hits.includes("getPrototypeOf"), hits.join(", "));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
