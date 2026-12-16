import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { parse } from "yaml";

import { repoRoot } from "../src/repo-root.ts";

const pinned = [
  "@modelcontextprotocol/sdk",
  "@opentelemetry/api",
  "@opentelemetry/sdk-trace",
  "@opentelemetry/exporter-trace-otlp-http",
] as const;

test("Model Context Protocol and OpenTelemetry packages are pinned exactly", () => {
  const spike = join(repoRoot(import.meta.url), "spikes/runtime");
  const pkg = JSON.parse(readFileSync(join(spike, "package.json"), "utf8")) as {
    dependencies: Record<string, string>;
  };
  const lock = JSON.parse(readFileSync(join(spike, "package-lock.json"), "utf8")) as {
    packages: Record<string, { version?: string; dependencies?: Record<string, string> }>;
  };
  const declared = lock.packages[""]?.dependencies ?? {};
  for (const name of pinned) {
    const version = pkg.dependencies[name];
    assert.equal(typeof version, "string", name);
    assert.match(version ?? "", /^\d+\.\d+\.\d+$/, name);
    assert.equal(declared[name], version, name);
    assert.equal(lock.packages[`node_modules/${name}`]?.version, version, name);
  }
});

test("Playwright MCP is pinned exactly in the root package and lockfile", () => {
  const root = repoRoot(import.meta.url);
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
    dependencies: Record<string, string>;
  };
  const version = pkg.dependencies["@playwright/mcp"];
  assert.match(version ?? "", /^\d+\.\d+\.\d+$/);
  const lock = parse(readFileSync(join(root, "pnpm-lock.yaml"), "utf8")) as {
    importers: Record<string, { dependencies?: Record<string, { specifier?: string; version?: string }> }>;
    packages: Record<string, unknown>;
  };
  const locked = lock.importers["."]?.dependencies?.["@playwright/mcp"];
  assert.equal(locked?.specifier, version);
  assert.equal(locked?.version, version);
  assert.ok(lock.packages[`@playwright/mcp@${version}`], version);
});
