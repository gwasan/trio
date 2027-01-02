import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";

import type { ModelProvider } from "../../model-provider/src/index.ts";
import { githubIssueBody, githubIssueTitle, runEngineer } from "../src/delivery.ts";
import { generateProduct, runTests } from "../src/generate.ts";
import "./fixture-browser-checkers.ts";

process.env.TRIO_BUILDER_DRIVER = "tool-loop";

function git(cwd: string, ...args: string[]): string {
  const identity = ["-c", "user.name=seed", "-c", "user.email=seed@localhost"];
  return execFileSync("git", [...identity, ...args], { cwd, encoding: "utf8" }).trim();
}

function repository(dir: string, files: Record<string, string>): void {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-b", "main");
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  git(dir, "add", ".");
  git(dir, "commit", "-m", "seed");
}

function stubProvider(script: (message: string, attempt: number) => string): ModelProvider {
  let attempt = 0;
  return {
    id: "openai-compatible",
    modelId: "stub-engineer",
    async complete(request) {
      attempt += 1;
      return script(request.message, attempt);
    },
  };
}

function writeLocalPackage(root: string, name: string, body: string): void {
  mkdirSync(join(root, "vendor", name), { recursive: true });
  writeFileSync(join(root, "vendor", name, "package.json"), `${JSON.stringify({ name, version: "1.0.0", main: "index.js" })}\n`);
  writeFileSync(join(root, "vendor", name, "index.js"), body);
}

test("runTests installs devDependencies when NODE_ENV is production", () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-201-devdeps-"));
  const saved = process.env.NODE_ENV;
  try {
    writeLocalPackage(checkout, "probe", "module.exports = { ready: true };\n");
    writeFileSync(
      join(checkout, "package.json"),
      `${JSON.stringify({
        name: "probe-app",
        scripts: { test: "node --test tests/probe.test.js" },
        devDependencies: { probe: "file:./vendor/probe" },
      })}\n`,
    );
    mkdirSync(join(checkout, "tests"));
    writeFileSync(
      join(checkout, "tests/probe.test.js"),
      `const assert = require("node:assert/strict");
const { test } = require("node:test");
const probe = require("probe");
test("devDependency is installed", () => {
  assert.equal(probe.ready, true);
});
`,
    );
    process.env.NODE_ENV = "production";
    const result = runTests(checkout, "node --test tests/probe.test.js");
    assert.equal(result.ok, true, result.out);
    assert.equal(existsSync(join(checkout, "node_modules/probe/index.js")), true);
  } finally {
    if (saved === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = saved;
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("runTests uses pnpm for a pnpm workspace and does not leave package-lock.json", () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-201-pnpm-"));
  try {
    writeLocalPackage(checkout, "probe", "module.exports = { ready: true };\n");
    writeFileSync(join(checkout, "pnpm-workspace.yaml"), "packages:\n  - .\n");
    writeFileSync(
      join(checkout, "package.json"),
      `${JSON.stringify({
        name: "probe-app",
        packageManager: "pnpm@10.33.4",
        scripts: { test: "node --test tests/probe.test.js" },
        dependencies: { probe: "file:./vendor/probe" },
      })}\n`,
    );
    mkdirSync(join(checkout, "tests"));
    writeFileSync(
      join(checkout, "tests/probe.test.js"),
      `const assert = require("node:assert/strict");
const { test } = require("node:test");
const probe = require("probe");
test("pnpm installed the dependency", () => {
  assert.equal(probe.ready, true);
});
`,
    );
    const result = runTests(checkout, "node --test tests/probe.test.js");
    assert.equal(result.ok, true, result.out);
    assert.equal(existsSync(join(checkout, "package-lock.json")), false);
    assert.equal(existsSync(join(checkout, "pnpm-lock.yaml")), true);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("runTests builds before test when package.json has a build script", () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-201-build-"));
  try {
    writeFileSync(
      join(checkout, "package.json"),
      `${JSON.stringify({
        name: "probe-app",
        scripts: {
          build: "node -e \"require('node:fs').mkdirSync('dist',{recursive:true});require('node:fs').writeFileSync('dist/app.js','module.exports={ready:true};\\n')\"",
          test: "node --test tests/app.test.js",
        },
      })}\n`,
    );
    mkdirSync(join(checkout, "tests"));
    writeFileSync(
      join(checkout, "tests/app.test.js"),
      `const assert = require("node:assert/strict");
const { test } = require("node:test");
const app = require("../dist/app.js");
test("compiled dist exists", () => {
  assert.equal(app.ready, true);
});
`,
    );
    const result = runTests(checkout, "node --test tests/app.test.js");
    assert.equal(result.ok, true, result.out);
    assert.equal(existsSync(join(checkout, "dist/app.js")), true);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("Engineer prompt includes package.json, an existing test sample, and node --test dist rules", async () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-201-prompt-"));
  try {
    writeFileSync(
      join(checkout, "package.json"),
      `${JSON.stringify({
        name: "lookup-api",
        packageManager: "pnpm@10.33.4",
        scripts: { build: "nest build", test: "node --test", lint: "eslint src", typecheck: "tsc --noEmit" },
        dependencies: { "@nestjs/core": "11.0.0" },
        devDependencies: { typescript: "5.9.3", supertest: "7.0.0" },
      })}\n`,
    );
    writeFileSync(join(checkout, "nest-cli.json"), `${JSON.stringify({ collection: "@nestjs/schematics" })}\n`);
    mkdirSync(join(checkout, "tests"));
    writeFileSync(
      join(checkout, "tests/contract.test.js"),
      `const assert = require("node:assert/strict");
const { test } = require("node:test");
test("health contract", () => {
  assert.equal(true, true);
});
`,
    );
    let prompt = "";
    await generateProduct({
      checkout,
      team: "team-a",
      title: "Add a lookup endpoint",
      stack: "nestjs",
      provider: stubProvider((message) => {
        prompt = message;
        return "not-a-manifest";
      }),
    });
    assert.match(prompt, /"packageManager": "pnpm@10.33.4"/);
    assert.match(prompt, /"build": "nest build"/);
    assert.match(prompt, /"test": "node --test"/);
    assert.match(prompt, /"supertest": "7.0.0"/);
    assert.match(prompt, /tests\/contract\.test\.js/);
    assert.match(prompt, /health contract/);
    assert.match(prompt, /node --test/);
    assert.match(prompt, /\.\.\/dist\//);
    assert.match(prompt, /require\('\.\.\/src\/\*\.ts'\)|require\("\.\.\/src\/\*\.ts"\)|Never require/);
    assert.match(prompt, /devDependencies/);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("githubIssueTitle stays concise and githubIssueBody is structured", () => {
  const goal =
    "Love that, let's keep the first change small: search by phone number, domain, or sender. Can you open the GitHub issue and put together a grounded plan?";
  const title = githubIssueTitle(goal, "Add lookup search for phone, domain, and sender.");
  assert.equal(title.length <= 80, true);
  assert.equal(title.includes("Can you open the GitHub issue"), false);
  assert.notEqual(title, goal.slice(0, 80));
  const body = githubIssueBody({
    team: "team-a",
    humanGoal: goal,
    plan: "Acceptance:\n- Search by phone, domain, and sender.\n- Automated tests cover the new routes.",
    repo: "example/api",
  });
  assert.match(body, /^Goal:/m);
  assert.match(body, /Acceptance Criteria:/);
  assert.match(body, /Target Repo:/);
  assert.match(body, /example\/api/);
  assert.match(body, /Team:/);
  assert.match(body, /team-a/);
  assert.match(body, /Search by phone, domain, and sender/);
});

test("GitHub delivery failure never returns a pulls list URL or a sha256 commit", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "trio-201-fail-"));
  const saved = { ...process.env };
  try {
    const remotes = join(scratch, "remotes");
    const remote = join(remotes, "example/shop.git");
    repository(join(scratch, "seed"), {
      Dockerfile: "FROM scratch\nUSER 65534\nHEALTHCHECK CMD true\nCMD [\"true\"]\n",
      "tests/app.test.js": "const { test } = require('node:test');\ntest('ok', () => {});\n",
      "package.json": `${JSON.stringify({ scripts: { test: "node --test" } })}\n`,
    });
    git(scratch, "clone", "--bare", join(scratch, "seed"), remote);
    const bin = join(scratch, "bin");
    mkdirSync(bin);
    writeFileSync(
      join(bin, "gh"),
      `#!/bin/sh
if [ "$1 $2" = "issue create" ]; then echo https://github.com/example/shop/issues/1; exit 0; fi
if [ "$1 $2" = "issue list" ]; then echo '[]'; exit 0; fi
echo unexpected >&2
exit 1
`,
    );
    chmodSync(join(bin, "gh"), 0o755);
    Object.assign(process.env, {
      PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
      GITHUB_TOKEN: "stand-in",
      TRIO_DELIVERY_MODE: "github",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: `url.file://${remotes}/.insteadOf`,
      GIT_CONFIG_VALUE_0: "https://github.com/",
    });
    const failed = await runEngineer({
      team: "team-a",
      title: "Keep a live generation error blocked",
      humanGoal: "Keep a live generation error blocked",
      repos: [{ name: "shop", repo: "example/shop", defaultBranch: "main" }],
      teamDir: join(scratch, "data/teams/team-a"),
      provider: stubProvider(() => {
        throw new Error("Fix: generated tests failed.");
      }),
    });
    assert.equal(failed.pullUrl === "" || failed.pullUrl === undefined, true);
    assert.equal(String(failed.pullUrl ?? "").includes("/pulls"), false);
    assert.equal((failed.commit ?? "").length === 64, false);
    assert.equal(failed.commit === "" || failed.commit === undefined, true);
    assert.equal(failed.checks.some((check) => !check.ok), true);
    assert.match(failed.checks.filter((check) => !check.ok).map((check) => check.detail).join("\n"), /generated tests failed|generation/i);
  } finally {
    process.env = saved;
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("GitHub delivery success opens a real pull request and records a 40-character commit", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "trio-201-pr-"));
  const saved = { ...process.env };
  try {
    const remotes = join(scratch, "remotes");
    const remote = join(remotes, "example/shop.git");
    repository(join(scratch, "seed"), {
      "README.md": "shop\n",
      "pnpm-workspace.yaml": "packages:\n  - .\n",
      "pnpm-lock.yaml": "lockfileVersion: '9.0'\n\nsettings:\n  autoInstallPeers: true\n  excludeLinksFromLockfile: false\n\nimporters:\n\n  .: {}\n",
      "package.json": `${JSON.stringify({ name: "shop", packageManager: "pnpm@10.33.4", scripts: { test: "node --test" } })}\n`,
    });
    git(scratch, "clone", "--bare", join(scratch, "seed"), remote);
    const bin = join(scratch, "bin");
    mkdirSync(bin);
    const log = join(scratch, "gh.log");
    writeFileSync(
      join(bin, "gh"),
      `#!/bin/sh
printf '%s\\n' "$*" >> "${log}"
if [ "$1 $2" = "issue create" ]; then echo https://github.com/example/shop/issues/1; exit 0; fi
if [ "$1 $2" = "issue list" ]; then echo '[]'; exit 0; fi
if [ "$1 $2" = "pr create" ]; then echo https://github.com/example/shop/pull/7; exit 0; fi
exit 1
`,
    );
    chmodSync(join(bin, "gh"), 0o755);
    Object.assign(process.env, {
      PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
      GITHUB_TOKEN: "stand-in",
      TRIO_DELIVERY_MODE: "github",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: `url.file://${remotes}/.insteadOf`,
      GIT_CONFIG_VALUE_0: "https://github.com/",
    });
    const goal =
      "Love that, let's keep the first change small: add a lookup health service with tests. Can you open the GitHub issue and put together a grounded plan?";
    const result = await runEngineer({
      team: "team-a",
      title: goal,
      humanGoal: goal,
      plan: "Acceptance:\n- Health endpoint returns ok.\n- Automated tests cover /health.",
      repos: [{ name: "shop", repo: "example/shop", defaultBranch: "main" }],
      teamDir: join(scratch, "data/teams/team-a"),
      provider: stubProvider(() =>
        JSON.stringify({
          files: [
            {
              path: "package.json",
              content: `${JSON.stringify({ name: "shop", packageManager: "pnpm@10.33.4", scripts: { test: "node --test tests/health.test.js", start: "node server.js" }, devDependencies: { "@playwright/test": "1.66.0", "@axe-core/playwright": "4.14.1" } }, null, 2)}\n`,
            },
            {
              path: "server.js",
              content: `const { createServer } = require("node:http");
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
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
    res.end("lookup");
  }).listen(port, "0.0.0.0");
}
if (require.main === module) start();
module.exports = { start };
`,
            },
            {
              path: "tests/health.test.js",
              content: `const assert = require("node:assert/strict");
const { test } = require("node:test");
test("health payload is ok", () => {
  assert.equal(JSON.stringify({ status: "ok" }), '{"status":"ok"}');
});
`,
            },
            {
              path: "Dockerfile",
              content: "FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nEXPOSE 3000\nUSER node\nHEALTHCHECK CMD true\nCMD [\"node\", \"server.js\"]\n",
            },
          ],
          summary: "Add a lookup HTTP service with /health, tests, and a Dockerfile.",
          testCommand: "node --test tests/health.test.js",
          dockerfilePath: "Dockerfile",
        }),
      ),
    });
    assert.equal(result.checks.every((check) => check.ok), true, JSON.stringify(result.checks));
    assert.equal(result.pullUrl, "https://github.com/example/shop/pull/7");
    assert.match(result.commit, /^[0-9a-f]{40}$/);
    assert.equal(git(remote, "rev-parse", result.branch), result.commit);
    const committed = git(remote, "ls-tree", "-r", "--name-only", result.branch);
    assert.equal(committed.split("\n").includes("package-lock.json"), false);
    const ghLog = readFileSync(log, "utf8");
    assert.match(ghLog, /issue create/);
    const titleLine = ghLog.split("\n").find((line) => line.startsWith("issue create")) ?? "";
    assert.equal(titleLine.includes(goal), false);
    assert.match(ghLog, /--title /);
    const titleMatch = /--title (.+?) --body/.exec(titleLine);
    assert.equal((titleMatch?.[1] ?? "").length <= 80, true);
    assert.match(ghLog, /Acceptance Criteria:/);
    assert.match(ghLog, /Target Repo:/);
  } finally {
    process.env = saved;
    rmSync(scratch, { recursive: true, force: true });
  }
});
