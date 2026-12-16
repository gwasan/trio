import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { repoRoot } from "../src/repo-root.ts";

const pinned = [
  "@modelcontextprotocol/sdk",
  "@opentelemetry/api",
  "@opentelemetry/sdk-trace",
  "@opentelemetry/exporter-trace-otlp-http",
] as const;

test("Model Context Protocol and OpenTelemetry packages are pinned exactly", () => {
  const pkg = JSON.parse(readFileSync(join(repoRoot(import.meta.url), "spikes/runtime/package.json"), "utf8")) as {
    dependencies: Record<string, string>;
  };
  for (const name of pinned) {
    const version = pkg.dependencies[name];
    assert.equal(typeof version, "string", name);
    assert.match(version ?? "", /^\d+\.\d+\.\d+$/, name);
  }
});
