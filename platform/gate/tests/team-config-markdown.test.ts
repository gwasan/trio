import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { dynamicBypassProblems, failingTeamFiles } from "../src/check-dynamic.ts";
import { repoRoot } from "../src/repo-root.ts";
import { createTempDir, deleteTempDir } from "../src/temp-dir.ts";

function write(root: string, rel: string, text: string): void {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

test("team configuration folders accept Markdown documentation and still reject other unlisted files", () => {
  const dir = createTempDir("trio-team-markdown-");
  const root = repoRoot(import.meta.url);
  try {
    write(dir, "config/teams/team-a/charter.md", "# Team A\n\nMaintain the team's services.\n");
    write(dir, "config/teams/team-b/notes/README.md", "# Team B notes\n");
    assert.deepEqual(dynamicBypassProblems(dir, root), []);
    assert.deepEqual(failingTeamFiles(dir, root), []);

    write(dir, "config/teams/team-a/loader.cjs", "module.exports = {};\n");
    write(dir, "config/teams/team-a/charter.md.ts", 'export const load = () => import("./other.ts");\n');
    write(dir, "config/teams/team-a/executable.mdx", "# notes\n");
    write(dir, "apps/team-a/web/AGENTS.md", "# notes\n");
    write(
      dir,
      "apps/team-a/api/src/load.ts",
      'import data from "../../../../config/teams/team-b/notes/README.md";\nexport default data;\n',
    );
    assert.deepEqual(failingTeamFiles(dir, root), [
      "apps/team-a/api/src/load.ts",
      "apps/team-a/web/AGENTS.md",
      "config/teams/team-a/charter.md.ts",
      "config/teams/team-a/executable.mdx",
      "config/teams/team-a/loader.cjs",
    ]);
  } finally {
    deleteTempDir(dir);
  }
});
