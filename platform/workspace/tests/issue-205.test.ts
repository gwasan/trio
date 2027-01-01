import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";

import { githubIssueTitle } from "../src/delivery.ts";
import { runTests } from "../src/generate.ts";
import { attachProductGate, bootProductHttp } from "../src/product-gate.ts";
import { linkBrowserCheckers } from "./fixture-browser-checkers.ts";

const passingDockerfile =
  'FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nUSER node\nHEALTHCHECK CMD node -e "fetch(\'http://127.0.0.1:\'+(process.env.PORT||3000)+\'/health\').then((r)=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"\nCMD ["node", "server.js"]\n';

const passingHtmlServer = `const { createServer } = require("node:http");
function start() {
  const port = Number(process.env.PORT || 3000);
  createServer((req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "ok" }));
      return;
    }
    if (req.url === "/favicon.ico") {
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<!doctype html><html lang=\\"en\\"><head><meta name=\\"viewport\\" content=\\"width=device-width, initial-scale=1\\"><title>Lookup</title></head><body><main><h1>Lookup</h1></main></body></html>");
  }).listen(port, "0.0.0.0");
}
start();
`;

function restoreEnv(saved: NodeJS.ProcessEnv): void {
  for (const key of Object.keys(process.env)) {
    if (!(key in saved)) delete process.env[key];
  }
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function writeFakeDocker(dir: string, ok: boolean): string {
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  const docker = join(bin, "docker");
  writeFileSync(docker, `#!/bin/sh\nexit ${ok ? 0 : 1}\n`);
  chmodSync(docker, 0o755);
  return `${bin}${delimiter}${process.env.PATH ?? ""}`;
}

function writeProduct(root: string): void {
  writeFileSync(
    join(root, "package.json"),
    `${JSON.stringify({ scripts: { test: "node --test", start: "node server.js", gate: "node scripts/trio-product-gate.mjs" } }, null, 2)}\n`,
  );
  writeFileSync(join(root, "server.js"), passingHtmlServer);
  mkdirSync(join(root, "tests"), { recursive: true });
  writeFileSync(
    join(root, "tests/health.test.js"),
    `const assert = require("node:assert/strict");
const { test } = require("node:test");
test("health", () => {
  assert.equal("ok", "ok");
});
`,
  );
  writeFileSync(join(root, "Dockerfile"), passingDockerfile);
}

test("runTests does not force CI when Docker is unavailable", () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-205-ci-"));
  const saved = { ...process.env };
  try {
    writeFileSync(
      join(checkout, "package.json"),
      `${JSON.stringify({
        name: "probe-app",
        scripts: { test: "node -e \"if (process.env.CI) process.exit(2); console.log('ci-unset')\"" },
      })}\n`,
    );
    process.env.CI = "1";
    delete process.env.GITHUB_ACTIONS;
    const dockerless = mkdtempSync(join(tmpdir(), "trio-205-nodocker-path-"));
    try {
      process.env.PATH = writeFakeDocker(dockerless, false);
      const result = runTests(checkout, "npm test");
      assert.equal(result.ok, true, result.out);
      assert.match(result.out, /ci-unset/);
    } finally {
      rmSync(dockerless, { recursive: true, force: true });
    }
  } finally {
    restoreEnv(saved);
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("npm run gate passes inside a container without Docker even when CI was set", () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-205-gate-"));
  const saved = { ...process.env };
  try {
    writeProduct(checkout);
    attachProductGate(checkout);
    linkBrowserCheckers(checkout);
    process.env.CI = "1";
    delete process.env.GITHUB_ACTIONS;
    process.env.PATH = `${process.env.PATH ?? ""}`;
    const dockerless = mkdtempSync(join(tmpdir(), "trio-205-nodocker-"));
    try {
      process.env.PATH = writeFakeDocker(dockerless, false);
      const result = runTests(checkout, "npm run gate");
      assert.equal(result.ok, true, result.out);
      assert.match(result.out, /trio-product-gate: ok/);
      assert.equal(result.out.includes("Docker is required for the container build check."), false);
    } finally {
      rmSync(dockerless, { recursive: true, force: true });
    }
  } finally {
    restoreEnv(saved);
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("runTests keeps CI only on GitHub Actions when docker is available", () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-205-gha-"));
  const saved = { ...process.env };
  const tools = mkdtempSync(join(tmpdir(), "trio-205-docker-"));
  try {
    writeFileSync(
      join(checkout, "package.json"),
      `${JSON.stringify({
        name: "probe-app",
        scripts: { test: "node -e \"if (process.env.CI !== '1' && process.env.CI !== 'true') process.exit(2); console.log('ci-kept')\"" },
      })}\n`,
    );
    process.env.GITHUB_ACTIONS = "true";
    process.env.CI = "true";
    process.env.PATH = writeFakeDocker(tools, true);
    const kept = runTests(checkout, "npm test");
    assert.equal(kept.ok, true, kept.out);
    assert.match(kept.out, /ci-kept/);

    process.env.PATH = writeFakeDocker(tools, false);
    writeFileSync(
      join(checkout, "package.json"),
      `${JSON.stringify({
        name: "probe-app",
        scripts: { test: "node -e \"if (process.env.CI) process.exit(2); console.log('ci-unset')\"" },
      })}\n`,
    );
    const skipped = runTests(checkout, "npm test");
    assert.equal(skipped.ok, true, skipped.out);
    assert.match(skipped.out, /ci-unset/);
  } finally {
    restoreEnv(saved);
    rmSync(checkout, { recursive: true, force: true });
    rmSync(tools, { recursive: true, force: true });
  }
});

test("bootProductHttp does not force CI when Docker is unavailable", async () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-205-boot-"));
  const saved = { ...process.env };
  try {
    writeFileSync(
      join(checkout, "package.json"),
      `${JSON.stringify({ scripts: { start: "node server.js" } })}\n`,
    );
    writeFileSync(
      join(checkout, "server.js"),
      `const { createServer } = require("node:http");
const port = Number(process.env.PORT || 3000);
createServer((req, res) => {
  if (process.env.CI) {
    res.writeHead(500, { "content-type": "text/plain" });
    res.end("ci-forced");
    return;
  }
  if (req.url === "/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: "ok" }));
    return;
  }
  if (req.url === "/favicon.ico") {
    res.writeHead(204);
    res.end();
    return;
  }
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end("<!doctype html><html lang=\\"en\\"><head><meta name=\\"viewport\\" content=\\"width=device-width, initial-scale=1\\"><title>Lookup</title></head><body><main><h1>Lookup</h1></main></body></html>");
}).listen(port, "0.0.0.0");
`,
    );
    process.env.CI = "1";
    delete process.env.GITHUB_ACTIONS;
    const booted = await bootProductHttp(checkout);
    assert.equal(booted.ok, true, booted.out);
  } finally {
    restoreEnv(saved);
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("githubIssueTitle prefers the plan and never uses conversational filler", () => {
  const fillers = [
    "Thanks. Please open the GitHub issue for lookup search by phone, domain, or sender.",
    "Great. Please open the GitHub issue for lookup search by phone, domain, or sender.",
    "Sounds good. Please open the GitHub issue for lookup search by phone, domain, or sender.",
    "Sure. Please open the GitHub issue for lookup search by phone, domain, or sender.",
    "Okay. Please open the GitHub issue for lookup search by phone, domain, or sender.",
    "Yes. Please open the GitHub issue for lookup search by phone, domain, or sender.",
  ];
  const plan = "Add lookup search for phone, domain, and sender.";
  for (const goal of fillers) {
    const title = githubIssueTitle(goal, plan);
    assert.equal(title, "Add lookup search for phone, domain, and sender");
    assert.equal(title.length <= 80, true);
    assert.equal(/^(?:Thanks|Great|Sounds good|Sure|Okay|Yes)\.?$/i.test(title), false);
  }

  const brief = [
    "Human goal: Thanks. Please open the GitHub issue for lookup search by phone, domain, or sender.",
    "Chief of Staff plan:",
    "Add lookup search for phone, domain, and sender.",
    "Acceptance:",
    "- Search by phone, domain, and sender.",
  ].join("\n");
  const fromBrief = githubIssueTitle(
    "Thanks. Please open the GitHub issue for lookup search by phone, domain, or sender.",
    brief,
  );
  assert.equal(fromBrief.length <= 80, true);
  assert.notEqual(fromBrief, "Thanks.");
  assert.equal(fromBrief.includes("Thanks"), false);
  assert.match(fromBrief, /lookup search/i);

  const stripped = githubIssueTitle(
    "Thanks. Please open the GitHub issue for lookup search by phone, domain, or sender.",
    "",
  );
  assert.equal(stripped.length <= 80, true);
  assert.notEqual(stripped, "Thanks.");
  assert.match(stripped, /lookup search/i);
});
