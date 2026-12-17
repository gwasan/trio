import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { createTempDir, deleteTempDir } from "../src/temp-dir.ts";
import { repoRoot } from "../src/repo-root.ts";
import { PROPERTY_FILE_BUDGET_MS, watchPropertyFile } from "./property-locks.ts";

const locksHref = pathToFileURL(join(repoRoot(import.meta.url), "platform/gate/tests/property-locks.ts")).href;

function runPropertyFile(budgetMs: number, body: string): { status: number; output: string } {
  const dir = createTempDir("trio-property-budget-");
  const file = join(dir, "sample.property.test.ts");
  writeFileSync(
    file,
    [
      `import { spawnSync } from "node:child_process";`,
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

test("a fast property file passes under simulated runner delay", () => {
  const result = runPropertyFile(80, `await new Promise((resolve) => setTimeout(resolve, 250));`);
  assert.equal(result.status, 0, result.output);
});

test("a genuinely slow property file fails the process CPU budget", () => {
  const result = runPropertyFile(
    40,
    `spawnSync(process.execPath, ["-e", "const start = process.cpuUsage(); while (process.cpuUsage(start).user < 150000) {}"]);`,
  );
  assert.notEqual(result.status, 0);
  assert.match(result.output, /process CPU/);
  assert.match(result.output, /Budget is 40ms/);
});
