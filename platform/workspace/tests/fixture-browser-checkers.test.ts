import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { assertFixtureLoadsPlaywright, linkBrowserCheckers } from "./fixture-browser-checkers.ts";

test("fixture setup links the pinned Playwright package and the fixture loads it", () => {
  const dir = mkdtempSync(join(tmpdir(), "trio-fixture-playwright-"));
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "fixture-web", scripts: { start: "node server.js" } }) + "\n");
    linkBrowserCheckers(dir);
    assertFixtureLoadsPlaywright(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
