import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { dynamicBypassProblems } from "../src/check-dynamic.ts";
import { repoRoot } from "../src/repo-root.ts";
import { createTempDir, deleteTempDir } from "../src/temp-dir.ts";

const root = repoRoot(import.meta.url);
const timer = "export const handle = setTimeout(() => undefined, 0);\n";

function write(dir: string, rel: string, text: string): void {
  const path = join(dir, rel);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
}

function team(dir: string, name: string): void {
  const folder = join(dir, "config/teams", name);
  mkdirSync(folder, { recursive: true });
  writeFileSync(
    join(folder, "team.yaml"),
    `team: ${name}\nstack:\n  web: nextjs\n  api: nestjs\nextra_checks: []\ntools: []\n`,
  );
}

test("a timer under a build-output name inside source still fails", () => {
  const dir = createTempDir("trio-build-source-");
  const caught = [
    "apps/payments/web/src/qa-banned.ts",
    "apps/payments/web/src/dist/qa-banned.ts",
    "apps/payments/web/src/out/qa-banned.ts",
    "apps/payments/web/src/next-env.d.ts",
    "apps/payments/api/src/dist/qa-banned.ts",
    "apps/payments/web/app/dist/qa-banned.tsx",
  ];
  const hidden = [
    "apps/payments/web/.next/types/qa-banned.ts",
    "apps/payments/web/next-env.d.ts",
    "apps/payments/web/out/qa-banned.ts",
    "apps/payments/api/dist/qa-banned.ts",
  ];
  try {
    team(dir, "payments");
    for (const rel of [...caught, ...hidden]) write(dir, rel, timer);
    const problems = dynamicBypassProblems(dir);
    for (const rel of caught) {
      assert.ok(
        problems.some((line) => line.includes("setTimeout") && line.includes(rel)),
        `${rel}\n${problems.join("\n")}`,
      );
    }
    for (const rel of hidden) {
      assert.equal(
        problems.some((line) => line.includes(rel)),
        false,
        `${rel}\n${problems.join("\n")}`,
      );
    }
  } finally {
    deleteTempDir(dir);
  }
});

test("a cross-team import inside src/dist still fails", () => {
  const dir = createTempDir("trio-build-cruise-");
  const bin = join(root, "node_modules/.bin/depcruise");
  const config = join(root, "platform/lint/dependency-cruiser.cjs");
  try {
    team(dir, "payments");
    team(dir, "orders");
    write(dir, "apps/orders/api/src/index.ts", 'export const team = "orders";\n');
    write(dir, "apps/orders/api/src/public.ts", "export {};\n");
    const leak = (ups: number) =>
      `import { team } from "${"../".repeat(ups)}orders/api/src/index.ts";\nexport const used = team;\n`;
    write(dir, "apps/payments/web/src/qa-cross.ts", leak(3));
    write(dir, "apps/payments/web/src/dist/qa-cross.ts", leak(4));
    write(dir, "apps/payments/web/.next/types/qa-cross.ts", leak(4));
    const result = spawnSync(bin, ["--config", config, "--output-type", "err-long", "apps"], {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, TRIO_CHECK_ROOT: dir, NODE_PATH: join(root, "node_modules") },
    });
    const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
    assert.notEqual(result.status, 0, output);
    assert.match(output, /apps\/payments\/web\/src\/qa-cross\.ts/);
    assert.match(output, /apps\/payments\/web\/src\/dist\/qa-cross\.ts/);
    assert.doesNotMatch(output, /apps\/payments\/web\/\.next\/types\/qa-cross\.ts/);
    assert.match(output, /no-cross-team-internal/);
  } finally {
    deleteTempDir(dir);
  }
});
