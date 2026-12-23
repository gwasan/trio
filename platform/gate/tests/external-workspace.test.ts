import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { specFileProblems } from "../src/check-openapi.ts";
import { externalRepoOnlyWorkspace } from "../src/external-workspace.ts";
import { layoutProblems } from "../src/layout.ts";
import { createTempDir, deleteTempDir } from "../src/temp-dir.ts";

function writeWorkspace(dir: string, targetRepos: string): void {
  mkdirSync(join(dir, "config/teams/payments"), { recursive: true });
  mkdirSync(join(dir, "specs/payments"), { recursive: true });
  writeFileSync(
    join(dir, "trio.config.yaml"),
    "app: workspace\nregion: ap-southeast-2\ngit:\n  url: https://github.com/example/workspace.git\n  ref: main\nteams:\n  - payments\n",
  );
  writeFileSync(join(dir, "config/teams/payments/team.yaml"), `team: payments\nextra_checks: []\ntools: []\n${targetRepos}`);
  writeFileSync(join(dir, "config/teams/payments/routines.yaml"), "routines: []\n");
  writeFileSync(join(dir, "specs/payments/.gitkeep"), "");
}

test("an external-repo-only workspace with no apps passes layout and OpenAPI", () => {
  const dir = createTempDir("trio-external-workspace-");
  try {
    writeWorkspace(
      dir,
      "targetRepos:\n  - name: payments\n    repo: example/payments\n    defaultBranch: main\n",
    );
    assert.equal(externalRepoOnlyWorkspace(dir), true);
    assert.deepEqual(layoutProblems(dir), []);
    assert.deepEqual(specFileProblems(dir), []);
  } finally {
    deleteTempDir(dir);
  }
});

test("an external-repo-only workspace with an empty apps directory still passes", () => {
  const dir = createTempDir("trio-external-empty-apps-");
  try {
    writeWorkspace(
      dir,
      "targetRepos:\n  - name: payments\n    repo: example/payments\n    defaultBranch: main\n",
    );
    mkdirSync(join(dir, "apps"), { recursive: true });
    assert.equal(externalRepoOnlyWorkspace(dir), true);
    assert.deepEqual(layoutProblems(dir), []);
    assert.deepEqual(specFileProblems(dir), []);
  } finally {
    deleteTempDir(dir);
  }
});

test("a workspace with no apps and no targetRepos still fails layout and OpenAPI", () => {
  const dir = createTempDir("trio-external-missing-");
  try {
    writeWorkspace(dir, "");
    assert.equal(externalRepoOnlyWorkspace(dir), false);
    const layout = layoutProblems(dir).join("\n");
    assert.match(layout, /apps\/payments\/api\/package\.json/);
    assert.match(specFileProblems(dir).join("\n"), /apps\/ is missing/);
  } finally {
    deleteTempDir(dir);
  }
});

test("a workspace whose only targetRepos entry is itself still fails", () => {
  const dir = createTempDir("trio-external-self-");
  try {
    writeWorkspace(
      dir,
      "targetRepos:\n  - name: workspace\n    repo: example/workspace\n    defaultBranch: main\n",
    );
    assert.equal(externalRepoOnlyWorkspace(dir), false);
    assert.match(layoutProblems(dir).join("\n"), /apps\/payments\/api\/package\.json/);
    assert.match(specFileProblems(dir).join("\n"), /apps\/ is missing/);
  } finally {
    deleteTempDir(dir);
  }
});

test("a workspace with local apps keeps the existing layout and OpenAPI checks", () => {
  const dir = createTempDir("trio-external-local-apps-");
  try {
    writeWorkspace(
      dir,
      "targetRepos:\n  - name: payments\n    repo: example/payments\n    defaultBranch: main\n",
    );
    mkdirSync(join(dir, "apps/payments/api"), { recursive: true });
    mkdirSync(join(dir, "apps/payments/web"), { recursive: true });
    assert.equal(externalRepoOnlyWorkspace(dir), false);
    assert.match(layoutProblems(dir).join("\n"), /apps\/payments\/api\/package\.json/);
    assert.match(specFileProblems(dir).join("\n"), /apps\/payments\/api\/openapi\.yaml/);
  } finally {
    deleteTempDir(dir);
  }
});
