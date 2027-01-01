import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { repoRoot } from "../src/repo-root.ts";
import { createTempDir, deleteTempDir } from "../src/temp-dir.ts";

const projects = [
  "tsconfig.json",
  "platform/agent-runtime/tsconfig.json",
  "platform/gate/tsconfig.json",
  "platform/portal/tsconfig.json",
  "platform/graphical-answers/tsconfig.json",
  "platform/model-provider/tsconfig.json",
  "platform/team-store/tsconfig.json",
  "platform/workspace/tsconfig.json",
  "packages/cli/tsconfig.json",
  "template/fixtures/demo/apps/catalog/api/tsconfig.json",
];

function typecheck(sources: Readonly<Record<string, string>>): { status: number | null; lines: string[] } {
  const repo = repoRoot(import.meta.url);
  const root = createTempDir("trio-typecheck-");
  const write = (rel: string, text: string): void => {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  };
  try {
    write("package.json", JSON.stringify({ name: "typecheck-fixture", private: true }));
    symlinkSync(join(repo, "node_modules"), join(root, "node_modules"));
    for (const project of projects) {
      write(project, JSON.stringify({ compilerOptions: { lib: ["es5"], types: [], strict: true }, files: ["index.ts"] }));
      write(join(dirname(project), "index.ts"), sources[project] ?? "export const value: number = 1;\n");
    }
    const module = JSON.stringify(join(repo, "platform/gate/src/typecheck.ts"));
    const code = `import { typecheckProjects } from ${module}; process.exit(await typecheckProjects(${JSON.stringify(root)}));`;
    const ran = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", "--input-type=module", "--eval", code], {
      cwd: root,
      encoding: "utf8",
    });
    assert.equal(ran.stderr, "");
    return { status: ran.status, lines: ran.stdout.trim().split("\n") };
  } finally {
    deleteTempDir(root);
  }
}

test("typecheck names every project in order and passes when all are clean", () => {
  const ran = typecheck({});
  assert.deepEqual(ran.lines, projects.map((project) => `typecheck ${project}`));
  assert.equal(ran.status, 0);
});

test("typecheck stops at the first broken project in order and prints its errors under its name", () => {
  const slow = Array.from({ length: 4000 }, (_, index) => `export const slow${index}: { a: number } = { a: ${index} };`).join("\n");
  const ran = typecheck({
    "platform/agent-runtime/tsconfig.json": `${slow}\nexport const first: number = "first";\n`,
    "platform/gate/tsconfig.json": 'export const second: number = "second";\n',
  });
  assert.equal(ran.status, 2);
  assert.deepEqual(ran.lines.slice(0, 2), projects.slice(0, 2).map((project) => `typecheck ${project}`));
  assert.equal(ran.lines.length, 3, ran.lines.join("\n"));
  assert.match(ran.lines[2] ?? "", /platform\/agent-runtime\/index\.ts\(4001,14\): error TS2322/);
});
