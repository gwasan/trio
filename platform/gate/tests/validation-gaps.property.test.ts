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
import { areaRules, readTeamStack } from "../src/stack-profile.ts";
import { createTempDir, deleteTempDir } from "../src/temp-dir.ts";
import { watchPropertyFile } from "./property-locks.ts";

watchPropertyFile();

const SEED = 20261216;
const RUNS = 100;
const root = repoRoot(import.meta.url);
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

test("declared build output is skipped and the same names inside source still fail", () => {
  assert.equal(SEED, 20261216);
  assert.ok(RUNS >= 100);
  const dir = createTempDir("trio-build-output-");
  const team = join(dir, "config/teams/payments");
  mkdirSync(team, { recursive: true });
  writeFileSync(
    join(team, "team.yaml"),
    "team: payments\nstack:\n  web: nextjs\n  api: nestjs\nextra_checks: []\ntools: []\n",
  );
  const labels = ["dist", "out", ".next", "next-env.d.ts"] as const;
  const word = fc
    .array(fc.constantFrom(..."abcdefghij"), { minLength: 1, maxLength: 8 })
    .map((chars) => chars.join(""));
  const depth = fc.array(fc.constantFrom("src", "app", "lib"), { minLength: 1, maxLength: 3 });
  const drawn = fc.sample(
    fc.record({
      area: fc.constantFrom("api" as const, "web" as const),
      label: fc.constantFrom(...labels),
      depth,
      body: word,
      kind: fc.constantFrom("comment" as const, "script" as const, "suppression" as const, "timer" as const),
    }),
    { seed: SEED, numRuns: RUNS },
  );
  assert.equal(drawn.length, RUNS);
  try {
    const placed = drawn.map((value, index) => {
      const kind = value.label === "next-env.d.ts" ? ("comment" as const) : value.kind;
      const sourceName = kind === "script" ? "public.js" : "note.ts";
      const text =
        kind === "comment"
          ? `export const value = 1;\n// ${value.body}\n`
          : kind === "suppression"
            ? `export const value = 1;\n// @ts-expect-error ${value.body}\n`
            : kind === "timer"
              ? "export const handle = setTimeout(() => undefined, 0);\n"
              : "export const value = 1;\n";
      const folder = value.depth.join("/");
      const nestedRel =
        value.label === "next-env.d.ts"
          ? `apps/payments/${value.area}/c${index}/${folder}/next-env.d.ts`
          : `apps/payments/${value.area}/c${index}/${folder}/${value.label}/${sourceName}`;
      const rootRel =
        value.label === "next-env.d.ts"
          ? `apps/payments/${value.area}/next-env.d.ts`
          : `apps/payments/${value.area}/${value.label}/c${index}/${sourceName}`;
      for (const rel of [nestedRel, rootRel]) {
        const path = join(dir, rel);
        mkdirSync(join(path, ".."), { recursive: true });
        writeFileSync(path, text);
      }
      return { ...value, kind, nestedRel, rootRel };
    });
    const comments = commentProblems(dir);
    const suppressions = suppressionProblems(dir).map((problem) => problem.message);
    const dynamic = dynamicBypassProblems(dir);
    const lists = { comment: comments, suppression: suppressions, script: dynamic, timer: dynamic };
    for (const value of placed) {
      const problems = lists[value.kind];
      const nestedHit =
        value.kind === "timer"
          ? problems.some((line) => line.includes("setTimeout") && line.includes(value.nestedRel))
          : problems.some((line) => line.includes(value.nestedRel));
      const rootHit = problems.some((line) => line.includes(value.rootRel));
      const declared = areaRules(value.area === "web" ? "nextjs" : "nestjs", value.area).buildOutput.includes(value.label);
      assert.equal(nestedHit && rootHit !== declared, true, `${value.nestedRel} ${value.rootRel} ${value.kind}`);
    }
    assert.equal(
      comments.some((line) => line.includes("apps/payments/api/dist/")),
      false,
    );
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
