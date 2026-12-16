import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { createTempDir, deleteTempDir } from "../src/temp-dir.ts";
import {
  affectedPackages,
  packageTaskFilters,
  readWorkspacePackages,
  type WorkspacePackage,
} from "../src/turbo-filter.ts";

function pkg(name: string, team: string, area: "apis" | "screens", dependencies: readonly string[] = []): WorkspacePackage {
  return { name, team, area, dir: `${area}/${team}`, dependencies };
}

function writePackage(root: string, area: "apis" | "screens", team: string, dependencies: Record<string, string> = {}): void {
  const dir = join(root, area, team);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "package.json"),
    `${JSON.stringify({ name: `@app/${team}-${area === "apis" ? "api" : "screen"}`, private: true, dependencies }, null, 2)}\n`,
  );
}

test("a changed team is selected with its dependants and not its dependencies", () => {
  const packages = [
    pkg("@app/billing-api", "billing", "apis"),
    pkg("@app/billing-screen", "billing", "screens"),
    pkg("@app/ledger-api", "ledger", "apis", ["@app/billing-api"]),
    pkg("@app/ledger-screen", "ledger", "screens"),
    pkg("@app/payments-api", "payments", "apis"),
    pkg("@app/payments-screen", "payments", "screens", ["@app/outside"]),
  ];
  assert.deepEqual(affectedPackages(["apis/billing/src/index.ts"], packages), [
    "@app/billing-api",
    "@app/billing-screen",
    "@app/ledger-api",
  ]);
  assert.deepEqual(affectedPackages(["screens/payments/src/index.ts"], packages), [
    "@app/payments-api",
    "@app/payments-screen",
  ]);
  assert.deepEqual(affectedPackages(["apis/ab/src/index.ts"], [
    pkg("@app/a-api", "a", "apis"),
    pkg("@app/a-screen", "a", "screens"),
    pkg("@app/ab-api", "ab", "apis"),
    pkg("@app/ab-screen", "ab", "screens"),
  ]), ["@app/ab-api", "@app/ab-screen"]);
  assert.deepEqual(affectedPackages(["README.md", "platform/gate/src/check.ts"], packages), []);
  assert.deepEqual(affectedPackages(["config/teams/billing/team.yaml"], packages), [
    "@app/billing-api",
    "@app/billing-screen",
    "@app/ledger-api",
  ]);
  assert.deepEqual(affectedPackages(["specs/payments/story.md"], packages), [
    "@app/payments-api",
    "@app/payments-screen",
  ]);
});

test("dependants follow a chain and a cycle", () => {
  const chain = [
    pkg("@app/a-api", "a", "apis"),
    pkg("@app/b-api", "b", "apis", ["@app/a-api"]),
    pkg("@app/c-api", "c", "apis", ["@app/b-api"]),
  ];
  assert.deepEqual(affectedPackages(["apis/a/src/index.ts"], chain), ["@app/a-api", "@app/b-api", "@app/c-api"]);
  assert.deepEqual(affectedPackages(["apis/c/src/index.ts"], chain), ["@app/c-api"]);
  const cycle = [
    pkg("@app/a-api", "a", "apis", ["@app/b-api"]),
    pkg("@app/b-api", "b", "apis", ["@app/a-api"]),
  ];
  assert.deepEqual(affectedPackages(["apis/a/src/index.ts"], cycle), ["@app/a-api", "@app/b-api"]);
});

test("package task filters run every package unless a pull request names changed files", () => {
  const dir = createTempDir("trio-turbo-filter-");
  try {
    writePackage(dir, "apis", "billing");
    writePackage(dir, "screens", "billing");
    writePackage(dir, "apis", "ledger", { "@app/billing-api": "workspace:*" });
    assert.equal(packageTaskFilters(dir, {}), undefined);
    assert.equal(packageTaskFilters(dir, { PR_NUMBER: "4" }), undefined);
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: "trio",
      GIT_AUTHOR_EMAIL: "trio@example.com",
      GIT_COMMITTER_NAME: "trio",
      GIT_COMMITTER_EMAIL: "trio@example.com",
    };
    const git = (args: readonly string[]) => {
      const result = spawnSync("git", [...args], { cwd: dir, encoding: "utf8", env: gitEnv });
      assert.equal(result.status, 0, result.stderr);
    };
    git(["init", "-b", "main"]);
    git(["add", "."]);
    git(["commit", "-m", "base"]);
    const base = spawnSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8", env: gitEnv });
    writeFileSync(join(dir, "README.md"), "docs\n");
    git(["add", "README.md"]);
    git(["commit", "-m", "docs"]);
    const docsHead = spawnSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8", env: gitEnv });
    assert.deepEqual(
      packageTaskFilters(dir, { PR_NUMBER: "4", BASE_SHA: base.stdout.trim(), HEAD_SHA: docsHead.stdout.trim() }),
      [],
    );
    writeFileSync(join(dir, "apis/billing/note.ts"), "export const marker = 1;\n");
    git(["add", "apis/billing/note.ts"]);
    git(["commit", "-m", "billing"]);
    const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8", env: gitEnv });
    assert.deepEqual(
      packageTaskFilters(dir, { PR_NUMBER: "4", BASE_SHA: base.stdout.trim(), HEAD_SHA: head.stdout.trim() }),
      ["@app/billing-api", "@app/billing-screen", "@app/ledger-api"],
    );
    assert.deepEqual(readWorkspacePackages(dir).map((item) => item.name), [
      "@app/billing-api",
      "@app/billing-screen",
      "@app/ledger-api",
    ]);
  } finally {
    deleteTempDir(dir);
  }
});
