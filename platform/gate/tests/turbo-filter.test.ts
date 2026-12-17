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

function pkg(name: string, team: string, area: "api" | "web", dependencies: readonly string[] = []): WorkspacePackage {
  return { name, team, area, dir: `apps/${team}/${area}`, dependencies };
}

function writePackage(root: string, area: "api" | "web", team: string, dependencies: Record<string, string> = {}): void {
  const dir = join(root, "apps", team, area);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "package.json"),
    `${JSON.stringify({ name: `@app/${team}-${area}`, private: true, dependencies }, null, 2)}\n`,
  );
}

test("a changed team is selected with its dependants and not its dependencies", () => {
  const packages = [
    pkg("@app/billing-api", "billing", "api"),
    pkg("@app/billing-web", "billing", "web"),
    pkg("@app/ledger-api", "ledger", "api", ["@app/billing-api"]),
    pkg("@app/ledger-web", "ledger", "web"),
    pkg("@app/payments-api", "payments", "api"),
    pkg("@app/payments-web", "payments", "web", ["@app/outside"]),
  ];
  assert.deepEqual(affectedPackages(["apps/billing/api/src/index.ts"], packages), [
    "@app/billing-api",
    "@app/billing-web",
    "@app/ledger-api",
  ]);
  assert.deepEqual(affectedPackages(["apps/payments/web/src/index.ts"], packages), [
    "@app/payments-api",
    "@app/payments-web",
  ]);
  assert.deepEqual(affectedPackages(["apps/ab/api/src/index.ts"], [
    pkg("@app/a-api", "a", "api"),
    pkg("@app/a-web", "a", "web"),
    pkg("@app/ab-api", "ab", "api"),
    pkg("@app/ab-web", "ab", "web"),
  ]), ["@app/ab-api", "@app/ab-web"]);
  assert.deepEqual(affectedPackages(["README.md", "platform/gate/src/check.ts"], packages), []);
  assert.deepEqual(affectedPackages(["config/teams/billing/team.yaml"], packages), [
    "@app/billing-api",
    "@app/billing-web",
    "@app/ledger-api",
  ]);
  assert.deepEqual(affectedPackages(["specs/payments/story.md"], packages), [
    "@app/payments-api",
    "@app/payments-web",
  ]);
});

test("a relative import selects the importing package when the target changes", () => {
  const dir = createTempDir("trio-import-edge-");
  try {
    writePackage(dir, "api", "billing");
    writePackage(dir, "web", "billing");
    writePackage(dir, "web", "ledger");
    mkdirSync(join(dir, "apps/billing/api/src"), { recursive: true });
    mkdirSync(join(dir, "apps/ledger/web/src"), { recursive: true });
    writeFileSync(join(dir, "apps/billing/api/src/index.ts"), "export function health() { return { status: \"ok\" }; }\n");
    writeFileSync(
      join(dir, "apps/ledger/web/src/index.ts"),
      'import { health } from "../../../billing/api/src/index.ts";\nexport const probe = health;\n',
    );
    const packages = readWorkspacePackages(dir);
    const ledger = packages.find((item) => item.name === "@app/ledger-web");
    assert.ok(ledger?.dependencies.includes("@app/billing-api"));
    assert.deepEqual(affectedPackages(["apps/billing/api/src/index.ts"], packages), [
      "@app/billing-api",
      "@app/billing-web",
      "@app/ledger-web",
    ]);
  } finally {
    deleteTempDir(dir);
  }
});

test("dependants follow a chain and a cycle", () => {
  const chain = [
    pkg("@app/a-api", "a", "api"),
    pkg("@app/b-api", "b", "api", ["@app/a-api"]),
    pkg("@app/c-api", "c", "api", ["@app/b-api"]),
  ];
  assert.deepEqual(affectedPackages(["apps/a/api/src/index.ts"], chain), ["@app/a-api", "@app/b-api", "@app/c-api"]);
  assert.deepEqual(affectedPackages(["apps/c/api/src/index.ts"], chain), ["@app/c-api"]);
  const cycle = [
    pkg("@app/a-api", "a", "api", ["@app/b-api"]),
    pkg("@app/b-api", "b", "api", ["@app/a-api"]),
  ];
  assert.deepEqual(affectedPackages(["apps/a/api/src/index.ts"], cycle), ["@app/a-api", "@app/b-api"]);
});

test("package task filters run every package unless a pull request names changed files", () => {
  const dir = createTempDir("trio-turbo-filter-");
  try {
    writePackage(dir, "api", "billing");
    writePackage(dir, "web", "billing");
    writePackage(dir, "api", "ledger", { "@app/billing-api": "workspace:*" });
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
    writeFileSync(join(dir, "apps/billing/api/note.ts"), "export const marker = 1;\n");
    git(["add", "apps/billing/api/note.ts"]);
    git(["commit", "-m", "billing"]);
    const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8", env: gitEnv });
    assert.deepEqual(
      packageTaskFilters(dir, { PR_NUMBER: "4", BASE_SHA: base.stdout.trim(), HEAD_SHA: head.stdout.trim() }),
      ["@app/billing-api", "@app/billing-web", "@app/ledger-api"],
    );
    assert.deepEqual(readWorkspacePackages(dir).map((item) => item.name), [
      "@app/billing-api",
      "@app/billing-web",
      "@app/ledger-api",
    ]);
  } finally {
    deleteTempDir(dir);
  }
});
