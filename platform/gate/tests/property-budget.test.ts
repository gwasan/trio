import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { createTempDir, deleteTempDir } from "../src/temp-dir.ts";
import { repoRoot } from "../src/repo-root.ts";
import { PROPERTY_FILE_BUDGET_MS, propertyFileChargeMs, watchPropertyFile } from "./property-locks.ts";

const locksHref = pathToFileURL(join(repoRoot(import.meta.url), "platform/gate/tests/property-locks.ts")).href;

function runPropertyFile(budgetMs: number, body: string): { status: number; output: string } {
  const dir = createTempDir("trio-property-budget-");
  const file = join(dir, "sample.property.test.ts");
  writeFileSync(
    file,
    [
      `import { spawn, spawnSync } from "node:child_process";`,
      `import { test } from "node:test";`,
      `import { watchPropertyFile } from ${JSON.stringify(locksHref)};`,
      `watchPropertyFile(${budgetMs});`,
      `test("sample", async () => {`,
      body,
      `});`,
      "",
    ].join("\n"),
  );
  try {
    const env = { ...process.env };
    for (const key of Object.keys(env)) {
      if (key.startsWith("NODE_TEST_")) delete env[key];
    }
    const result = spawnSync(
      process.execPath,
      ["--experimental-strip-types", "--test", "--test-concurrency=1", file],
      { encoding: "utf8", env },
    );
    return { status: result.status ?? 1, output: `${result.stdout ?? ""}${result.stderr ?? ""}` };
  } finally {
    deleteTempDir(dir);
  }
}

test("the property file budget stays 30s", () => {
  assert.equal(PROPERTY_FILE_BUDGET_MS, 30_000);
});

test("a caller cannot raise the property file budget", () => {
  assert.throws(() => watchPropertyFile(PROPERTY_FILE_BUDGET_MS + 1), /30,?000/);
});

function budgetNumbers(output: string): { wall: number; cpu: number; charged: number } {
  const match = output.match(/property-budget file=\S+ hook=property-locks\.ts wall=(\d+) cpu=(\d+) charged=(\d+)/);
  assert.ok(match, output);
  return { wall: Number(match[1]), cpu: Number(match[2]), charged: Number(match[3]) };
}

test("a fast property file passes under simulated runner delay", () => {
  const result = runPropertyFile(80, `await new Promise((resolve) => setTimeout(resolve, 250));`);
  assert.equal(result.status, 0, result.output);
  const numbers = budgetNumbers(result.output);
  assert.ok(numbers.wall >= 250, result.output);
  assert.ok(numbers.cpu < 80, result.output);
  assert.equal(numbers.charged, Math.min(numbers.wall, numbers.cpu));
});

test("parallel child CPU is charged on the clock, not as a sum", () => {
  // The readme file on CI: 23944ms wall, 30883ms CPU. A CPU sum fails that file. The charge does not.
  assert.equal(propertyFileChargeMs(23_944, 30_883), 23_944);
  assert.ok(propertyFileChargeMs(23_944, 30_883) < PROPERTY_FILE_BUDGET_MS);
  assert.ok(propertyFileChargeMs(35_000, 35_000) >= PROPERTY_FILE_BUDGET_MS);
  assert.ok(propertyFileChargeMs(35_000, 20) < PROPERTY_FILE_BUDGET_MS);
  const result = runPropertyFile(
    8_000,
    [
      `const burn = "const start = process.cpuUsage(); while (true) { const used = process.cpuUsage(start); if (used.user + used.system >= 180000) break; }";`,
      `const kids = [0, 1].map(() => spawn(process.execPath, ["-e", burn], { stdio: "ignore" }));`,
      `await Promise.all(kids.map((kid) => new Promise((resolve) => kid.on("exit", resolve))));`,
    ].join("\n"),
  );
  assert.equal(result.status, 0, result.output);
  const numbers = budgetNumbers(result.output);
  assert.equal(numbers.charged, propertyFileChargeMs(numbers.wall, numbers.cpu));
  assert.ok(numbers.cpu > 200, result.output);
  if (numbers.cpu > numbers.wall) assert.equal(numbers.charged, numbers.wall);
});

test("a genuinely slow property file fails the process CPU budget", () => {
  const result = runPropertyFile(
    40,
    `spawnSync(process.execPath, ["-e", "const start = process.cpuUsage(); while (true) { const used = process.cpuUsage(start); if (used.user + used.system >= 150000) break; }"]);`,
  );
  assert.notEqual(result.status, 0);
  assert.match(result.output, /process CPU/);
  assert.match(result.output, /Budget is 40ms/);
});
