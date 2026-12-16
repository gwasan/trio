import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { ALLOWED_FILE, findTimerUses, scanTimerSources } from "../src/check-timers.js";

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
