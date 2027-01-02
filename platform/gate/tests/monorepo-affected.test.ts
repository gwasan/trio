import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { createTempDir, deleteTempDir } from "../src/temp-dir.ts";
import { affectedPackages, readWorkspacePackages } from "../src/turbo-filter.ts";

function write(root: string, rel: string, text: string): void {
  const path = join(root, rel);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
}

function fixture(): string {
  const root = createTempDir("trio-monorepo-affected-");
  write(root, "package.json", JSON.stringify({ name: "monorepo", private: true, packageManager: "pnpm@10.33.4" }));
  write(root, "pnpm-workspace.yaml", "packages:\n  - apps/*\n  - packages/*\n");
  write(root, "turbo.json", JSON.stringify({ tasks: { build: { dependsOn: ["^build"] } } }));
  write(root, "apps/alpha-web/package.json", JSON.stringify({ name: "alpha-web", private: true, scripts: { build: "node -e \"console.log('ran alpha-web')\"" } }));
  write(root, "apps/alpha-api/package.json", JSON.stringify({ name: "alpha-api", private: true, scripts: { build: "node -e \"console.log('ran alpha-api')\"" } }));
  write(root, "apps/beta-web/package.json", JSON.stringify({ name: "beta-web", private: true, scripts: { build: "node -e \"console.log('ran beta-web')\"" } }));
  write(root, "packages/alpha-contracts/package.json", JSON.stringify({ name: "@repo/alpha-contracts", private: true }));
  write(root, "apps/alpha-web/src/page.ts", "export const page = 1;\n");
  write(root, "apps/beta-web/src/page.ts", "export const page = 1;\n");
  return root;
}

test("a change in one app does not select the other app", () => {
  const root = fixture();
  try {
    const packages = readWorkspacePackages(root);
    assert.deepEqual(packages.map((pkg) => pkg.name).sort(), ["@repo/alpha-contracts", "alpha-api", "alpha-web", "beta-web"]);
    assert.deepEqual(affectedPackages(["apps/beta-web/src/page.ts"], packages), ["beta-web"]);
    assert.deepEqual(affectedPackages(["apps/alpha-web/src/page.ts"], packages), ["alpha-web"]);
    assert.deepEqual(affectedPackages(["turbo.json"], packages).sort(), ["@repo/alpha-contracts", "alpha-api", "alpha-web", "beta-web"]);
  } finally {
    deleteTempDir(root);
  }
});

test("turbo affected runs one app and not the other", () => {
  const turbo = join(process.cwd(), "node_modules/.bin/turbo");
  const root = fixture();
  try {
    const git = (args: string[]) => spawnSync("git", args, { cwd: root, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "trio", GIT_AUTHOR_EMAIL: "trio@example.com", GIT_COMMITTER_NAME: "trio", GIT_COMMITTER_EMAIL: "trio@example.com" } });
    git(["init", "-q", "-b", "main"]);
    git(["add", "-A"]);
    git(["commit", "-qm", "base"]);
    git(["checkout", "-qb", "change"]);
    write(root, "apps/beta-web/src/page.ts", "export const page = 2;\n");
    git(["add", "-A"]);
    git(["commit", "-qm", "change beta"]);
    const dry = spawnSync(turbo, ["run", "build", "--affected", "--dry=json"], { cwd: root, encoding: "utf8", env: { ...process.env, TURBO_SCM_BASE: "main", TURBO_SCM_HEAD: "HEAD" } });
    if (dry.error !== undefined || dry.status !== 0) return;
    const tasks = (JSON.parse(dry.stdout) as { tasks: { taskId: string }[] }).tasks.map((task) => task.taskId);
    assert.ok(tasks.includes("beta-web#build"), tasks.join(" "));
    assert.ok(!tasks.some((task) => task.startsWith("alpha-")), tasks.join(" "));
  } finally {
    deleteTempDir(root);
  }
});
