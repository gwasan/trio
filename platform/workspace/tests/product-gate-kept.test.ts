import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { nextjsAdapter } from "../src/adapters/nextjs.ts";
import {
  generatedTestProblems,
  packageUsesNodeTest,
  readsApplicationSource,
  renderedHtmlControlProblems,
  samePageQueryLinkProblems,
} from "../src/product-gate.ts";

test("the Next.js scaffold start script binds 0.0.0.0 and Jest expect is rejected", () => {
  const scaffold = nextjsAdapter.scaffold({ name: "sample", role: "frontend" });
  const pkgFile = scaffold.find((file) => file.path === "apps/sample/package.json");
  assert.ok(pkgFile);
  const pkg = JSON.parse(pkgFile.content) as { scripts: { start: string } };
  assert.match(pkg.scripts.start, /(?:--hostname|-H)\s+0\.0\.0\.0/);
  const root = mkdtempSync(join(tmpdir(), "trio-jest-"));
  try {
    mkdirSync(join(root, "tests"));
    writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { test: "node --test" } }));
    writeFileSync(join(root, "tests/api.test.js"), "test(\"x\", () => { expect(1).toBe(1); });\n");
    assert.equal(packageUsesNodeTest(root), true);
    assert.equal(generatedTestProblems(root).some((problem) => problem.includes("Jest expect")), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("readsApplicationSource catches join(process.cwd()), join(__dirname), and variable-path bypasses", () => {
  assert.equal(
    readsApplicationSource(
      'const { readFileSync } = require("node:fs");\nconst { join } = require("node:path");\nconst src = readFileSync(join(process.cwd(), "app", "page.tsx"), "utf8");\n',
    ),
    true,
  );
  assert.equal(
    readsApplicationSource(
      'const { readFileSync } = require("node:fs");\nconst { join } = require("node:path");\nconst src = readFileSync(join(__dirname, "../app/page.tsx"), "utf8");\n',
    ),
    true,
  );
  assert.equal(
    readsApplicationSource(
      'const fs = require("node:fs");\nconst pageFile = "components/SearchBox.tsx";\nconst src = fs.readFileSync(pageFile, "utf8");\n',
    ),
    true,
  );
  assert.equal(
    readsApplicationSource(
      'const { readFileSync } = require("node:fs");\nconst { join } = require("node:path");\nconst pkg = JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf8"));\n',
    ),
    false,
  );
});

test("renderedHtmlControlProblems catches unwired inputs, unnamed form fields, and bare buttons", () => {
  const deadHome =
    '<!doctype html><html lang="en"><body><main><div><label for="q">Search</label><input id="q" type="text"><button type="submit">Go</button></div></main></body></html>';
  const deadProblems = renderedHtmlControlProblems("/", deadHome, false);
  assert.equal(deadProblems.some((problem) => /<input> control outside a <form>/.test(problem)), true);
  assert.equal(deadProblems.some((problem) => /<button> outside a <form>/.test(problem)), true);
  const missingName =
    '<!doctype html><html lang="en"><body><main><form action="/lookup" method="GET"><input id="q" type="text"><button type="submit">Go</button></form></main></body></html>';
  assert.equal(renderedHtmlControlProblems("/", missingName, false).some((problem) => /without a name attribute/.test(problem)), true);
  const wired =
    '<!doctype html><html lang="en"><body><main><form action="/lookup" method="GET"><input id="q" name="q" type="text"><button type="submit">Go</button></form></main></body></html>';
  assert.deepEqual(renderedHtmlControlProblems("/", wired, false), []);
  assert.deepEqual(renderedHtmlControlProblems("/", deadHome, true), []);
});

test("samePageQueryLinkProblems fails ignored same-page query links and allows working query links", async () => {
  const baseHtml = '<!doctype html><html lang="en"><body><main><h1>Directory</h1><a href="?q=Alpha">Alpha</a><a href="?q=Beta">Beta</a></main></body></html>';
  const ignored = await samePageQueryLinkProblems("/", baseHtml, "http://127.0.0.1:3000", async () => ({
    status: 200,
    body: baseHtml,
  }));
  assert.equal(ignored.some((problem) => /returns the same rendered page text/.test(problem)), true);
  const working = await samePageQueryLinkProblems("/", baseHtml, "http://127.0.0.1:3000", async (url) => ({
    status: 200,
    body: url.includes("Alpha")
      ? '<!doctype html><html lang="en"><body><main><h1>Directory</h1><p>Result for Alpha</p></main></body></html>'
      : baseHtml,
  }));
  assert.deepEqual(working, []);
});
