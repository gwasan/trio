import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import fc from "fast-check";

import { main } from "../../../packages/cli/src/cli.ts";
import { commentProblems, hasBannedComment } from "../src/check-comments.ts";
import { dynamicBypassProblems } from "../src/check-dynamic.ts";
import { suppressionProblems } from "../src/check-strict.ts";
import { repoRoot } from "../src/repo-root.ts";
import { readTeamStack } from "../src/stack-profile.ts";
import { createTempDir, deleteTempDir } from "../src/temp-dir.ts";
import { watchPropertyFile } from "./property-locks.ts";

watchPropertyFile();

const SEED = 20261216;
const RUNS = 100;
const root = repoRoot(import.meta.url);
const folders = [".next", "dist", "out"] as const;

test("one team keeps a web stack and an api stack at the same time", async () => {
  assert.equal(SEED, 20261216);
  assert.ok(RUNS >= 100);
  const webIds = ["plain", "nextjs"] as const;
  const apiIds = ["plain", "nestjs"] as const;
  const profileIds = ["plain", "nextjs", "nestjs"] as const;
  const dir = createTempDir("trio-area-stack-");
  const team = join(dir, "config/teams/payments");
  mkdirSync(team, { recursive: true });
  try {
    await fc.assert(
      fc.asyncProperty(
        fc.record({
          web: fc.constantFrom(...webIds),
          api: fc.constantFrom(...apiIds),
          first: fc.constantFrom(...profileIds),
          second: fc.constantFrom(...profileIds),
        }),
        async (value) => {
          const lines = ["team: payments", "stack:"];
          if (value.web !== "plain") lines.push(`  web: ${value.web}`);
          if (value.api !== "plain") lines.push(`  api: ${value.api}`);
          lines.push("extra_checks: []", "tools: []");
          writeFileSync(join(team, "team.yaml"), `${lines.join("\n")}\n`);
          const web = readTeamStack(dir, "payments", "web");
          const api = readTeamStack(dir, "payments", "api");
          await assert.rejects(
            () => main(["add-team", "other", "--stack", value.first, "--stack", value.second, "--dir", dir]),
            /Fix: --stack was given more than once/,
          );
          return web === value.web && api === value.api;
        },
      ),
      { seed: SEED, numRuns: RUNS },
    );
    const slipped = await fc.check(
      fc.property(
        fc.record({ web: fc.constantFrom(...webIds), api: fc.constantFrom(...apiIds) }),
        (value) => {
          const stored = value.api;
          return stored === value.web && stored === value.api;
        },
      ),
      { seed: SEED, numRuns: RUNS },
    );
    assert.equal(slipped.failed, true);
  } finally {
    deleteTempDir(dir);
  }
});

test("framework build folders are skipped and the same bytes in source still fail", () => {
  assert.equal(SEED, 20261216);
  assert.ok(RUNS >= 100);
  const dir = createTempDir("trio-build-output-");
  const team = join(dir, "config/teams/payments");
  mkdirSync(team, { recursive: true });
  writeFileSync(join(team, "team.yaml"), "team: payments\nextra_checks: []\ntools: []\n");
  const word = fc
    .array(fc.constantFrom(..."abcdefghij"), { minLength: 1, maxLength: 8 })
    .map((chars) => chars.join(""));
  try {
    fc.assert(
      fc.property(
        fc.record({
          folder: fc.constantFrom(...folders),
          body: word,
          kind: fc.constantFrom("comment" as const, "script" as const, "suppression" as const, "timer" as const),
        }),
        (value) => {
          const sourceName = value.kind === "script" ? "public.js" : "note.ts";
          const text =
            value.kind === "comment"
              ? `export const value = 1;\n// ${value.body}\n`
              : value.kind === "suppression"
                ? `export const value = 1;\n// @ts-expect-error ${value.body}\n`
                : value.kind === "timer"
                  ? "export const handle = setTimeout(() => undefined, 0);\n"
                  : "export const value = 1;\n";
          const source = join(dir, "apps/payments/api/src", sourceName);
          const built = join(dir, "apps/payments/api", value.folder, "types", sourceName);
          mkdirSync(join(source, ".."), { recursive: true });
          mkdirSync(join(built, ".."), { recursive: true });
          writeFileSync(source, text);
          writeFileSync(built, text);
          const sourceRel = `apps/payments/api/src/${sourceName}`;
          const problems =
            value.kind === "comment"
              ? commentProblems(dir)
              : value.kind === "suppression"
                ? suppressionProblems(dir).map((problem) => problem.message)
                : dynamicBypassProblems(dir);
          const sourceHit =
            value.kind === "timer"
              ? problems.some((line) => line.includes("setTimeout") && line.includes(sourceRel))
              : problems.some((line) => line.includes(sourceRel));
          const buildHit = problems.some((line) => line.includes(`/${value.folder}/`));
          return sourceHit && !buildHit;
        },
      ),
      { seed: SEED, numRuns: RUNS },
    );
    const slipped = fc.check(
      fc.property(fc.constantFrom(...folders), (folder) => {
        const source = join(dir, "apps/payments/api/src/note.ts");
        const built = join(dir, "apps/payments/api", folder, "types/note.ts");
        mkdirSync(join(source, ".."), { recursive: true });
        mkdirSync(join(built, ".."), { recursive: true });
        const text = "export const value = 1;\n// slipped\n";
        writeFileSync(source, text);
        writeFileSync(built, text);
        return commentProblems(dir).some((line) => line.includes(`/${folder}/`));
      }),
      { seed: SEED, numRuns: RUNS },
    );
    assert.equal(slipped.failed, true);
  } finally {
    deleteTempDir(dir);
  }
});

test("generated next-env.d.ts comments stay out of the gate and the template ignores build output", () => {
  assert.equal(SEED, 20261216);
  assert.ok(RUNS >= 100);
  const ignore = readFileSync(join(root, "template/app/.gitignore"), "utf8").split("\n");
  const required = [".next/", "out/", "next-env.d.ts", "dist/"];
  const dir = createTempDir("trio-next-env-");
  const team = join(dir, "config/teams/payments");
  mkdirSync(team, { recursive: true });
  writeFileSync(join(team, "team.yaml"), "team: payments\nstack:\n  web: nextjs\nextra_checks: []\ntools: []\n");
  const word = fc
    .array(fc.constantFrom(..."abcdefghij "), { minLength: 1, maxLength: 12 })
    .map((chars) => chars.join("").trim())
    .filter((text) => text.length > 0 && !/eslint|license|spdx|@ts|reference|biome/i.test(text));
  try {
    fc.assert(
      fc.property(word, (body) => {
        const text = `/// <reference types="next" />\n// ${body}\n`;
        if (!hasBannedComment(text)) return false;
        const generated = join(dir, "apps/payments/web/next-env.d.ts");
        const source = join(dir, "apps/payments/web/src/kept.ts");
        mkdirSync(join(generated, ".."), { recursive: true });
        mkdirSync(join(source, ".."), { recursive: true });
        writeFileSync(generated, text);
        writeFileSync(source, `export const value = 1;\n// ${body}\n`);
        const problems = commentProblems(dir);
        const ignored = required.every((line) => ignore.includes(line));
        return (
          ignored &&
          problems.some((line) => line.includes("apps/payments/web/src/kept.ts")) &&
          !problems.some((line) => line.includes("next-env.d.ts"))
        );
      }),
      { seed: SEED, numRuns: RUNS },
    );
    const slipped = fc.check(
      fc.property(word, (body) => {
        const generated = join(dir, "apps/payments/web/next-env.d.ts");
        mkdirSync(join(generated, ".."), { recursive: true });
        writeFileSync(generated, `export const value = 1;\n// ${body}\n`);
        return commentProblems(dir).some((line) => line.includes("next-env.d.ts"));
      }),
      { seed: SEED, numRuns: RUNS },
    );
    assert.equal(slipped.failed, true);
  } finally {
    deleteTempDir(dir);
  }
});
