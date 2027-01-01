import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { attachProductGate, bootProductHttp } from "../src/product-gate.ts";
import { affectedDeployableApps, ensureTurborepoTestSetup, monorepoDockerfileProblems } from "../src/monorepo-apps.ts";
import { productDockerfileProblems } from "../src/product-gate.ts";
import { linkBrowserCheckers } from "./fixture-browser-checkers.ts";

function temp(prefix: string): string {
  return mkdtempSync(join(process.env.TMPDIR || tmpdir(), prefix));
}

function write(root: string, rel: string, text: string): void {
  const path = join(root, rel);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
}

function dockerfile(prune: string, health = true): string {
  return [
    "FROM node:22-alpine",
    "WORKDIR /app",
    "COPY . .",
    "RUN turbo prune " + prune + " --docker",
    "USER node",
    health ? "HEALTHCHECK CMD node -e \"process.exit(0)\"" : "",
    "CMD [\"node\", \"server.mjs\"]",
    "",
  ].filter((line) => line !== "").join("\n");
}

const webServer = `import http from "node:http";
const port = Number(process.env.PORT || 3000);
http.createServer((req, res) => {
  if (req.url === "/favicon.ico") {
    res.writeHead(204);
    res.end();
    return;
  }
  res.writeHead(200, { "content-type": "text/html" });
  res.end('<!doctype html><html lang="en"><head><title>Home</title><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><main>home</main></body></html>');
}).listen(port, "127.0.0.1");
`;

const apiServer = `import http from "node:http";
const port = Number(process.env.PORT || 3001);
http.createServer((req, res) => {
  if (req.url === "/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: "ok" }));
    return;
  }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ ok: true }));
}).listen(port, "127.0.0.1");
`;

function linkTurbo(root: string): void {
  mkdirSync(join(root, "node_modules", ".bin"), { recursive: true });
  symlinkSync(join(process.cwd(), "node_modules", "turbo"), join(root, "node_modules", "turbo"));
  symlinkSync(join(process.cwd(), "node_modules", ".bin", "turbo"), join(root, "node_modules", ".bin", "turbo"));
}

function fakeDocker(root: string): string {
  const bin = join(root, "fake-bin");
  mkdirSync(bin, { recursive: true });
  const log = join(root, "docker-args.log");
  writeFileSync(join(bin, "docker"), `#!/bin/sh
echo "$@" >> "${log}"
if [ "$1" = "info" ]; then exit 0; fi
exit 0
`);
  chmodSync(join(bin, "docker"), 0o755);
  return bin;
}

function monorepo(): string {
  const root = temp("trio-apps-mono-");
  write(root, "package.json", JSON.stringify({
    name: "monorepo",
    private: true,
    packageManager: "pnpm@10.33.4",
    scripts: { build: "turbo run build", typecheck: "turbo run typecheck", test: "turbo run test" },
  }, null, 2) + "\n");
  write(root, "pnpm-workspace.yaml", "packages:\n  - apps/*\n  - packages/*\n");
  write(root, "pnpm-lock.yaml", "lockfileVersion: '9.0'\n\nimporters:\n  .: {}\n");
  write(root, "turbo.json", JSON.stringify({
    tasks: {
      build: { dependsOn: ["^build"] },
      typecheck: {},
      test: { dependsOn: ["^test"] },
    },
  }, null, 2) + "\n");
  write(root, "apps/shop-web/package.json", JSON.stringify({
    name: "shop-web",
    private: true,
    type: "module",
    scripts: { build: "node build.mjs", typecheck: "node build.mjs", start: "node server.mjs", test: "node --test" },
  }, null, 2) + "\n");
  write(root, "apps/shop-api/package.json", JSON.stringify({
    name: "shop-api",
    private: true,
    type: "module",
    scripts: { build: "node build.mjs", typecheck: "node build.mjs", start: "node server.mjs", test: "node --test" },
  }, null, 2) + "\n");
  write(root, "apps/shop-web/build.mjs", "console.log('built shop-web');\n");
  write(root, "apps/shop-api/build.mjs", "console.log('built shop-api');\n");
  write(root, "apps/shop-web/server.mjs", webServer);
  write(root, "apps/shop-api/server.mjs", apiServer);
  write(root, "apps/shop-web/test/home.test.mjs", "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('web', () => { assert.equal(1, 1); });\n");
  write(root, "apps/shop-api/test/health.test.mjs", "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('api', () => { assert.equal(1, 1); });\n");
  write(root, "apps/shop-web/Dockerfile", dockerfile("shop-web"));
  write(root, "apps/shop-api/Dockerfile", dockerfile("shop-api"));
  linkTurbo(root);
  linkBrowserCheckers(root);
  linkBrowserCheckers(join(root, "apps/shop-web"));
  return root;
}

function runGate(checkout: string, extra: NodeJS.ProcessEnv = {}): ReturnType<typeof spawnSync> {
  return spawnSync(process.execPath, ["scripts/trio-product-gate.mjs"], {
    cwd: checkout,
    encoding: "utf8",
    timeout: 180_000,
    env: { ...process.env, NODE_PATH: join(process.cwd(), "node_modules"), ...extra },
  });
}

test("an apps monorepo builds, boots and health-checks each app", async () => {
  const root = monorepo();
  try {
    attachProductGate(root, "node");
    const bin = fakeDocker(root);
    const ran = runGate(root, { PATH: bin + ":" + (process.env.PATH ?? ""), CI: "1" });
    const out = String(ran.stdout) + String(ran.stderr);
    assert.equal(ran.status, 0, out);
    assert.match(out, /trio-product-gate: ok/);
    assert.match(out, /Health rule:/);
    assert.match(out, /booted apps\/shop-api/);
    const dockerLog = readFileSync(join(root, "docker-args.log"), "utf8");
    assert.match(dockerLog, /build -f apps\/shop-web\/Dockerfile/);
    assert.match(dockerLog, /build -f apps\/shop-api\/Dockerfile/);
    assert.doesNotMatch(dockerLog, /build -t trio-product-gate:[0-9]+ \./);
    const booted = await bootProductHttp(root);
    assert.equal(booted.ok, true, booted.out);
    assert.match(booted.out, /apps\/shop-web: GET \/ HTTP 200 HTML/);
    assert.match(booted.out, /apps\/shop-api: GET \/health HTTP 200 JSON/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the gate stops probing an app once the health rule is met", () => {
  const root = monorepo();
  try {
    const log = join(root, "missed.log");
    const counted = (server: string, missing: string): string =>
      server.replace("http.createServer((req, res) => {", `http.createServer((req, res) => {
  if (req.url === "${missing}") {
    appendFileSync(${JSON.stringify(log)}, "${missing}\\n");
    res.writeHead(404, { "content-type": "application/json" });
    res.end("{}");
    return;
  }`).replace('import http from "node:http";', 'import http from "node:http";\nimport { appendFileSync } from "node:fs";');
    write(root, "missed.log", "");
    write(root, "apps/shop-web/server.mjs", counted(webServer, "/health"));
    write(root, "apps/shop-api/server.mjs", counted(apiServer, "/"));
    attachProductGate(root, "node");
    const ran = runGate(root, { PATH: fakeDocker(root) + ":" + (process.env.PATH ?? ""), CI: "1" });
    const out = String(ran.stdout) + String(ran.stderr);
    assert.equal(ran.status, 0, out);
    assert.match(out, /booted apps\/shop-api/);
    const misses = readFileSync(log, "utf8").split("\n").filter((line) => line !== "");
    assert.equal(misses.length < 10, true, `${misses.length} probes of a missing path`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a single-app repository still requires the root Dockerfile and GET /health", async () => {
  const root = temp("trio-single-app-");
  try {
    write(root, "package.json", JSON.stringify({
      name: "single",
      private: true,
      type: "module",
      scripts: { start: "node server.mjs", test: "node --test" },
    }, null, 2) + "\n");
    write(root, "server.mjs", apiServer);
    write(root, "tests/health.test.mjs", "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('ok', () => { assert.equal(1, 1); });\n");
    write(root, "Dockerfile", [
      "FROM node:22-alpine",
      "WORKDIR /app",
      "COPY . .",
      "USER node",
      "HEALTHCHECK CMD node -e \"process.exit(0)\"",
      "CMD [\"node\", \"server.mjs\"]",
      "",
    ].join("\n"));
    linkBrowserCheckers(root);
    attachProductGate(root, "node");
    const ran = runGate(root);
    const out = String(ran.stdout) + String(ran.stderr);
    assert.equal(ran.status, 0, out);
    assert.match(out, /trio-product-gate: ok/);
    assert.doesNotMatch(out, /Health rule:/);
    const booted = await bootProductHttp(root);
    assert.equal(booted.ok, true, booted.out);
    assert.match(booted.out, /GET \/health HTTP 200/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("turbo affected falls back to all packages when there is no Git repository", () => {
  const root = monorepo();
  try {
    attachProductGate(root, "node");
    const bin = fakeDocker(root);
    const ran = runGate(root, { PATH: bin + ":" + (process.env.PATH ?? ""), CI: "1" });
    const out = String(ran.stdout) + String(ran.stderr);
    assert.equal(ran.status, 0, out);
    assert.match(out, /trio-product-gate: turbo run typecheck$/m);
    assert.doesNotMatch(out, /turbo run typecheck --affected/);
    assert.doesNotMatch(out, /not part of a Git repository/);
    assert.deepEqual(affectedDeployableApps(root).map((app) => app.dir).sort(), ["apps/shop-api", "apps/shop-web"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a per-app Dockerfile without turbo prune or HEALTHCHECK fails", () => {
  const root = monorepo();
  try {
    write(root, "apps/shop-web/Dockerfile", dockerfile("shop-web", false));
    const missingHealth = monorepoDockerfileProblems(root, productDockerfileProblems);
    assert.equal(missingHealth.some((problem) => problem.includes("HEALTHCHECK")), true, missingHealth.join("\n"));
    write(root, "apps/shop-web/Dockerfile", [
      "FROM node:22-alpine",
      "WORKDIR /app",
      "COPY . .",
      "USER node",
      "HEALTHCHECK CMD node -e \"process.exit(0)\"",
      "CMD [\"node\", \"server.mjs\"]",
      "",
    ].join("\n"));
    const missingPrune = monorepoDockerfileProblems(root, productDockerfileProblems);
    assert.equal(missingPrune.some((problem) => problem.includes("turbo prune")), true, missingPrune.join("\n"));
    attachProductGate(root, "node");
    const ran = runGate(root);
    const out = String(ran.stdout) + String(ran.stderr);
    assert.notEqual(ran.status, 0, out);
    assert.match(out, /turbo prune/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a missing root test script on a Turborepo becomes turbo run test", () => {
  const root = monorepo();
  try {
    const pkgPath = join(root, "package.json");
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { scripts: Record<string, string> };
    delete pkg.scripts.test;
    writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n");
    const turboPath = join(root, "turbo.json");
    const turbo = JSON.parse(readFileSync(turboPath, "utf8")) as { tasks: Record<string, unknown> };
    delete turbo.tasks.test;
    writeFileSync(turboPath, JSON.stringify(turbo, null, 2) + "\n");
    const written = ensureTurborepoTestSetup(root);
    assert.deepEqual(written.sort(), ["package.json", "turbo.json"]);
    const nextPkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { scripts: Record<string, string> };
    assert.equal(nextPkg.scripts.test, "turbo run test");
    const nextTurbo = JSON.parse(readFileSync(turboPath, "utf8")) as { tasks: Record<string, unknown> };
    assert.notEqual(nextTurbo.tasks.test, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
