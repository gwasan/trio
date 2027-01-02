import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";

import type { ModelProvider } from "../../model-provider/src/index.ts";
import { runEngineer } from "../src/delivery.ts";
import { linkBrowserCheckers } from "./fixture-browser-checkers.ts";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=seed", "-c", "user.email=seed@localhost", ...args], { cwd, encoding: "utf8" }).trim();
}

function write(dir: string, name: string, text: string): void {
  mkdirSync(join(dir, name, ".."), { recursive: true });
  writeFileSync(join(dir, name), text);
}

type Replay = { attemptCapUsd: number; inputPerMillion: number; outputPerMillion: number; steps: { input?: number; output?: number; reasoning?: number; cache?: { read?: number; write?: number } }[] };
const replay = JSON.parse(readFileSync(new URL("./fixtures/builder-replays/cost-cap-usage.json", import.meta.url), "utf8")) as Replay;

async function scenario(stamped: boolean, recorded: boolean): Promise<void> {

  const scratch = mkdtempSync(join(tmpdir(), "trio-stamp-postwrite-"));
  const saved = { ...process.env };
  try {
    const seed = join(scratch, "seed");
    mkdirSync(seed, { recursive: true });
    write(seed, "package.json", JSON.stringify({ name: "northwind-orders", scripts: { test: "node --test tests/health.test.js", start: "node server.js" } }) + "\n");
    write(seed, "server.js", "const { createServer } = require(\"node:http\");\ncreateServer((req, res) => {\n  if (req.url === \"/health\") { res.writeHead(200, { \"content-type\": \"application/json\" }); res.end(JSON.stringify({ status: \"ok\" })); return; }\n  res.writeHead(200, { \"content-type\": \"text/plain\" }); res.end(\"orders\");\n}).listen(Number(process.env.PORT || 3000), \"0.0.0.0\");\n");
    write(seed, "tests/health.test.js", "const { test } = require(\"node:test\");\ntest(\"health\", () => {});\n");
    write(seed, "Dockerfile", "FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nUSER node\nHEALTHCHECK CMD true\nCMD [\"node\", \"server.js\"]\n");
    linkBrowserCheckers(seed);
    git(seed, "init", "-b", "main");
    git(seed, "add", "-A");
    git(seed, "commit", "-q", "-m", "seed");
    const remotes = join(scratch, "remotes");
    const remote = join(remotes, "example/northwind-api.git");
    mkdirSync(remotes, { recursive: true });
    git(scratch, "clone", "-q", "--bare", seed, remote);
    const bin = join(scratch, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "gh"), "#!/bin/sh\nif [ \"$1 $2\" = \"issue list\" ]; then echo '[]'; exit 0; fi\nif [ \"$1 $2\" = \"issue create\" ]; then echo https://github.com/example/northwind-api/issues/1; exit 0; fi\nif [ \"$1 $2\" = \"pr list\" ]; then echo '[]'; exit 0; fi\necho https://github.com/example/northwind-api/pull/2\n");
    chmodSync(join(bin, "gh"), 0o755);
    Object.assign(process.env, {
      PATH: bin + delimiter + (process.env.PATH ?? ""),
      GITHUB_TOKEN: "stand-in",
      TRIO_DELIVERY_MODE: "github",
      TRIO_BUILDER_DRIVER: "tool-loop",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "url.file://" + remotes + "/.insteadOf",
      GIT_CONFIG_VALUE_0: "https://github.com/",
    });
    const teamDir = join(scratch, "data/teams/operations");
    const control = join(scratch, 'control');
    mkdirSync(control);
    const database = join(control, 'usage.db');
    writeFileSync(join(control, 'budget.json'), JSON.stringify({
      attemptCapUsd: recorded ? replay.attemptCapUsd : 4,
      totalCapUsd: 32,
      previousSpendUsd: 15.7545,
      inputPerMillion: replay.inputPerMillion,
      outputPerMillion: replay.outputPerMillion,
      reserveUsd: recorded ? 0.1 : 0,
      database,
    }));
    const usage = recorded ? replay.steps : [{ input: 4_000_000, output: 0 }];
    writeFileSync(join(control, 'replay.json'), JSON.stringify(usage));
    const builder = join(bin, 'opencode');
    writeFileSync(builder, [
      '#!/usr/bin/env node',
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      "const { spawnSync } = require('node:child_process');",
      "const { DatabaseSync } = require('node:sqlite');",
      "if (process.argv[2] === '--version') { console.log('1.0.0'); process.exit(0); }",
      "const control = process.env.TRIO_COST_CONTROL_DIR;",
      "fs.appendFileSync(path.join(control, 'turns'), 'turn' + String.fromCharCode(10));",
      "fs.writeFileSync(path.join(process.cwd(), 'tests/orders.test.js'), \"const { test } = require('node:test'); test('orders', () => {});\");",
      "const env = { ...process.env, GIT_INDEX_FILE: path.join(process.cwd(), '.git/fixture-index') };",
      "spawnSync('git', ['add', '-A', '--', '.'], { env });",
      "const tree = spawnSync('git', ['write-tree'], { env, encoding: 'utf8' }).stdout.trim();",
      "fs.rmSync(env.GIT_INDEX_FILE, { force: true });",
      "if (process.env.FIXTURE_STAMP === '1') fs.writeFileSync(path.join(process.cwd(), '.git/trio-gate-pass'), tree + String.fromCharCode(10));",
      "const db = new DatabaseSync(path.join(control, 'usage.db'));",
      "db.exec('create table if not exists part (data text)');",
      "for (const tokens of JSON.parse(fs.readFileSync(path.join(control, 'replay.json'), 'utf8'))) db.prepare('insert into part(data) values (?)').run(JSON.stringify({ type: 'step-finish', tokens }));",
      "db.close();",
      "setTimeout(() => {",
      "  fs.appendFileSync(path.join(control, 'extra-calls'), 'extra' + String.fromCharCode(10));",
      "  fs.appendFileSync(path.join(process.cwd(), 'tests/orders.test.js'), String.fromCharCode(10));",
      "  process.exit(0);",
      "}, 1500);",
      '',
    ].join(String.fromCharCode(10)));
    chmodSync(builder, 0o755);
    Object.assign(process.env, {
      TRIO_COST_CONTROL_DIR: control,
      TRIO_BUILDER_DRIVER: 'opencode',
      TRIO_OPENCODE_BIN: builder,
      TRIO_MODEL: 'scripted-builder',
      FIXTURE_STAMP: stamped ? '1' : '0',
    });
    let modelCalls = 0;
    const provider: ModelProvider = {
      id: 'bedrock' as const,
      modelId: 'scripted-builder',
      complete: async () => { modelCalls += 1; throw new Error('Model calls are forbidden in this test.'); },
    };
    const originalFetch = globalThis.fetch;
    const external: string[] = [];
    globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith('http://127.0.0.1') || url.startsWith('http://localhost')) return originalFetch(input, init);
      external.push(new URL(url).origin + new URL(url).pathname);
      throw new Error('External requests are forbidden in this test.');
    };
    try {
      const result = await runEngineer({
        team: 'operations',
        title: 'Add an orders unit test',
        repos: [{ name: 'northwind-api', repo: 'example/northwind-api', defaultBranch: 'main' }],
        teamDir,
        provider,
      });
      const detail = result.checks.map((check) => check.detail).join(String.fromCharCode(10));
      assert.equal(existsSync(join(control, 'turns')), true, detail);
      assert.equal(readFileSync(join(control, 'turns'), 'utf8').trim().split(String.fromCharCode(10)).length, 1, detail);
      assert.equal(existsSync(join(control, 'extra-calls')), false, detail);
      assert.equal(modelCalls, 0, detail);
      assert.deepEqual(external.filter((url) => !url.startsWith('https://api.github.com/') && !url.startsWith('http://169.254.169.254/')), [], detail);
      if (stamped) {
        assert.equal(result.pullUrl, 'https://github.com/example/northwind-api/pull/2', detail);
        assert.notEqual(result.commit, '', detail);
        assert.equal(git(join(scratch, 'remotes/example/northwind-api.git'), 'rev-parse', 'refs/heads/' + result.branch), result.commit);
        const phase = JSON.parse(readFileSync(join(control, 'phase.json'), 'utf8')) as { phase: string; stamped: boolean };
        assert.equal(phase.phase, 'delivering');
        assert.equal(phase.stamped, true);
      } else {
        assert.equal(result.pullUrl, '', detail);
        assert.match(detail, /cost cap was reached/);
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  } finally {
    process.env = saved;
    rmSync(scratch, { recursive: true, force: true });
  }
}

test('reaching the cost cap after a passing stamp still pushes and opens the pull request', async () => {
  await scenario(true, false);
});

test('recorded usage replay delivers the stamped tree without further model calls', async () => {
  await scenario(true, true);
});

test('reaching the cost cap without a passing stamp refuses delivery and starts no new builder turn', async () => {
  await scenario(false, false);
});
