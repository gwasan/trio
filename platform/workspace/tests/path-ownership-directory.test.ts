import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { pathOwnershipProblems, preparePathOwnership } from "../src/path-ownership.ts";
import { attachProductGate } from "../src/product-gate.ts";

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "user.name=seed", "-c", "user.email=seed@localhost", ...args], { cwd, encoding: "utf8" }).trim();

const write = (root: string, rel: string, text: string): void => {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};

test("path ownership enforces every file when a changed path is a directory without EISDIR", () => {
  const root = mkdtempSync(join(tmpdir(), "trio-dir-ownership-"));
  try {
    const repo = join(root, "repo");
    mkdirSync(repo, { recursive: true });
    write(repo, "package.json", JSON.stringify({ name: "dir-app", scripts: { test: "node --test tests/health.test.js", start: "node server.js" } }) + "\n");
    write(repo, "server.js", "module.exports = {};\n");
    write(repo, "tests/health.test.js", 'const { test } = require("node:test");\nconst assert = require("node:assert/strict");\ntest("ok", () => assert.equal(1, 1));\n');
    write(repo, "Dockerfile", 'FROM node:22-alpine\nUSER node\nHEALTHCHECK CMD true\nCMD ["node", "server.js"]\n');
    write(repo, "apps/web/app/billing/page.tsx", "export const billing = 1;\n");
    write(repo, "apps/web/app/support/page.tsx", "export const support = 1;\n");
    attachProductGate(repo, "node");
    git(repo, "init", "-q", "-b", "main");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "seed");

    git(repo, "checkout", "-q", "-b", "trio/team-a/dir-replace");
    preparePathOwnership(repo, {
      team: "team-a",
      repo: "example/dir-app",
      defaultBranch: "main",
      ownedPaths: ["apps/web/app/billing/**"],
      teamOwners: [
        { team: "team-a", paths: ["apps/web/app/billing/**"] },
        { team: "team-b", paths: ["apps/web/app/support/**"] },
      ],
      sharedPaths: [],
    });

    rmSync(join(repo, "apps/web/app/support/page.tsx"));
    write(repo, "apps/web/app/support/page.tsx/nested.ts", "export const nested = 1;\n");
    write(repo, "apps/web/app/support/page.tsx/deeper/leaf.ts", "export const leaf = 2;\n");

    const problems = pathOwnershipProblems(repo, ["apps/web/app/support/page.tsx"], "team-a");
    assert.equal(problems.some((line) => line.includes("apps/web/app/support/page.tsx/nested.ts") && line.includes("team-b")), true, problems.join("\n"));
    assert.equal(problems.some((line) => line.includes("apps/web/app/support/page.tsx/deeper/leaf.ts") && line.includes("team-b")), true, problems.join("\n"));

    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const ran = spawnSync(process.execPath, ["scripts/trio-product-gate.mjs"], { cwd: repo, encoding: "utf8", timeout: 60_000, env });
    assert.notEqual(ran.status, 0);
    const out = String(ran.stdout) + String(ran.stderr);
    assert.equal(out.includes("EISDIR"), false, out);
    assert.equal(out.includes("apps/web/app/support/page.tsx/nested.ts"), true, out);
    assert.equal(out.includes("apps/web/app/support/page.tsx/deeper/leaf.ts"), true, out);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
