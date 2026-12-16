import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { checkJsonschemaBin, validateSchema } from "../src/check-config.ts";
import { inspectTsconfig } from "../src/check-strict.ts";
import { layoutProblems } from "../src/layout.ts";
import { repoRoot } from "../src/repo-root.ts";
import { createTempDir, deleteTempDir } from "../src/temp-dir.ts";
import {
  areaRules,
  parseStackProfile,
  prefixMatches,
  readTeamStack,
  stackProfiles,
  stacksDirectory,
  teamStackProblems,
} from "../src/stack-profile.ts";
import { teamSourceFindings } from "../src/team-source.ts";

const root = repoRoot(import.meta.url);

function findings(text: string, file: string, stack: string): string[] {
  return teamSourceFindings(text, file, [], [], () => stack);
}

function temp(): string {
  return createTempDir("trio-stack-");
}

test("profiles load from config/stacks and the file name is the id", () => {
  const profiles = stackProfiles();
  const ids = [...profiles.keys()].sort();
  assert.deepEqual(ids, ["nestjs", "nextjs", "plain"]);
  for (const id of ids) {
    assert.equal(profiles.get(id)?.id, id);
    assert.equal(profiles.get(id)?.adapter, undefined);
  }
  const next = profiles.get("nextjs");
  assert.equal(next?.area, "screens");
  assert.deepEqual(next?.rules.assetExtensions, [".css", ".module.css", ".svg", ".png", ".ico", ".woff2"]);
  assert.deepEqual(next?.rules.rootExtensions, [".js", ".mjs"]);
  assert.deepEqual(next?.rules.entries.oneOf, ["app", "pages"]);
  const nest = profiles.get("nestjs");
  assert.equal(nest?.area, "apis");
  assert.deepEqual(nest?.rules.assetExtensions, []);
  assert.deepEqual(nest?.rules.entries.required, ["src/index.ts", "src/main.ts"]);
  assert.equal(areaRules("nextjs", "apis").rootExtensions.length, 0);
  assert.equal(areaRules("nestjs", "screens").builtins.length, 0);
  assert.equal(areaRules("missing", "screens").assetExtensions.length, 0);
  assert.equal(prefixMatches("react", "react"), true);
  assert.equal(prefixMatches("react/jsx-runtime", "react"), true);
  assert.equal(prefixMatches("react-dom", "react"), false);
  assert.equal(prefixMatches("@nestjs/common", "@nestjs/"), true);
});

test("a profile that names an unknown adapter is refused", () => {
  const plain = readFileSync(join(stacksDirectory(), "plain.yaml"), "utf8");
  assert.throws(
    () => parseStackProfile("tiny.yaml", `${plain.replace("id: plain", "id: tiny")}\nadapter: missing\n`),
    /Fix: tiny\.yaml sets adapter missing/,
  );
  assert.throws(() => parseStackProfile("other.yaml", plain), /Fix: other\.yaml id must be other/);
});

test("stack profiles match the JSON schema", () => {
  const bin = checkJsonschemaBin(root);
  const schema = join(root, "config/schema/stack.schema.json");
  for (const name of ["plain.yaml", "nextjs.yaml", "nestjs.yaml"]) {
    const result = validateSchema(bin, schema, join(root, "config/stacks", name));
    assert.equal(result.ok, true, result.message);
  }
});

test("an unknown stack id fails the team file and a missing id stays plain", () => {
  const dir = temp();
  try {
    writeTeam(dir, "ledger", "nope");
    writeTeam(dir, "billing", undefined);
    const problems = teamStackProblems(dir);
    assert.equal(problems.length, 1);
    assert.match(problems[0] ?? "", /Fix: config\/teams\/ledger\/team\.yaml stack must name a file in config\/stacks\//);
    assert.match(problems[0] ?? "", /nextjs/);
    assert.equal(readTeamStack(dir, "billing"), "plain");
    assert.equal(readTeamStack(dir, "ledger"), "plain");
  } finally {
    deleteTempDir(dir);
  }
});

test("layout asks for the profile entry and nothing extra on plain", () => {
  const dir = temp();
  try {
    writeTeam(dir, "ledger", "nextjs");
    writeTeam(dir, "billing", "nestjs");
    writeTeam(dir, "payments", undefined);
    const problems = layoutProblems(dir);
    assert.ok(problems.some((line) => line.includes("screens/ledger") && line.includes("app, pages")));
    assert.ok(problems.some((line) => line.includes("apis/billing/src/main.ts")));
    assert.equal(
      problems.some((line) => line.includes("payments") && (line.includes("src/main.ts") || line.includes("app, pages"))),
      false,
    );
  } finally {
    deleteTempDir(dir);
  }
});

test("compiler options from the profile are allowed only on that area", () => {
  const dir = temp();
  const base = join(root, "platform/tsconfig/base.json");
  try {
    writeTeam(dir, "ledger", "nextjs");
    writeTeam(dir, "billing", "nestjs");
    writeTeam(dir, "payments", undefined);
    writeTsconfig(dir, "screens/ledger", base, { jsx: "react-jsx" });
    writeTsconfig(dir, "apis/ledger", base, { jsx: "react-jsx" });
    writeTsconfig(dir, "apis/billing", base, { experimentalDecorators: true, emitDecoratorMetadata: true });
    writeTsconfig(dir, "screens/billing", base, { experimentalDecorators: true });
    writeTsconfig(dir, "screens/payments", base, { jsx: "react-jsx" });
    writeTsconfig(dir, "screens/ledger-bad", base, { jsx: "preserve" });
    writeTeam(dir, "ledger-bad", "nextjs");
    assert.deepEqual(inspectTsconfig(dir, join(dir, "screens/ledger/tsconfig.json")), []);
    assert.match(inspectTsconfig(dir, join(dir, "apis/ledger/tsconfig.json"))[0]?.message ?? "", /delete compilerOptions\.jsx/);
    assert.deepEqual(inspectTsconfig(dir, join(dir, "apis/billing/tsconfig.json")), []);
    assert.match(inspectTsconfig(dir, join(dir, "screens/billing/tsconfig.json"))[0]?.message ?? "", /delete compilerOptions\.experimentalDecorators/);
    assert.match(inspectTsconfig(dir, join(dir, "screens/payments/tsconfig.json"))[0]?.message ?? "", /delete compilerOptions\.jsx/);
    assert.match(inspectTsconfig(dir, join(dir, "screens/ledger-bad/tsconfig.json"))[0]?.message ?? "", /must be react-jsx/);
  } finally {
    deleteTempDir(dir);
  }
});

test("nextjs allows screen assets, root config, and process.env only in the boundary file", () => {
  const next = "nextjs";
  assert.deepEqual(findings("export const value = 1;\n", "screens/ledger/next.config.mjs", next), []);
  assert.deepEqual(findings("export const value = 1;\n", "screens/ledger/next.config.js", next), []);
  assert.ok(findings("export const value = 1;\n", "screens/ledger/src/hack.js", next).includes("a .js file"));
  assert.ok(findings("export const value = 1;\n", "apis/ledger/next.config.mjs", next).includes("a .mjs file"));
  for (const file of ["app/globals.css", "app/home.module.css", "app/mark.svg", "public/icon.png", "public/favicon.ico", "fonts/text.woff2"]) {
    assert.deepEqual(findings("export const host = process.env.HOST;\n", `screens/ledger/${file}`, next), [], file);
    assert.ok(findings("export const value = 1;\n", `apis/ledger/${file}`, next).length > 0, file);
    assert.ok(findings("export const value = 1;\n", `screens/payments/${file}`, "plain").length > 0, file);
  }
  assert.deepEqual(findings("export const host = process.env.HOST;\n", "screens/ledger/src/env.ts", next), []);
  assert.ok(findings("export const host = process.env.HOST;\n", "screens/ledger/app/page.tsx", next).includes("process.env"));
  assert.ok(findings("export const host = process.env.HOST;\n", "apis/ledger/src/env.ts", next).includes("process.env"));
  assert.ok(findings("export const host = process.env.HOST;\n", "screens/payments/src/env.ts", "plain").includes("process.env"));
  assert.ok(findings("export const code = process.exit(0);\n", "screens/ledger/src/env.ts", next).includes("process.exit"));
  assert.ok(findings('export const meta = Reflect.metadata("design:type", String);\n', "screens/ledger/src/index.ts", next).includes("Reflect.metadata"));
  assert.deepEqual(findings('import { Inter } from "next/font";\nexport const font = Inter;\n', "screens/ledger/app/page.tsx", next), []);
  assert.ok(findings('import { extra } from "react-dom-extra";\nexport const value = extra;\n', "screens/ledger/app/page.tsx", next).includes("react-dom-extra"));
  assert.equal(prefixMatches("react-dom/client", "react-dom"), true);
});

test("nestjs allows Reflect metadata only with the import, and no extra extensions", () => {
  const nest = "nestjs";
  const reflect = 'import "reflect-metadata";\nexport const meta = Reflect.metadata("design:type", String);\n';
  assert.deepEqual(findings(reflect, "apis/billing/src/main.ts", nest), []);
  assert.ok(findings('export const meta = Reflect.metadata("design:type", String);\n', "apis/billing/src/main.ts", nest).includes("Reflect.metadata"));
  assert.ok(findings(reflect, "screens/billing/src/main.ts", nest).length > 0);
  assert.ok(findings('import "reflect-metadata";\nexport const value = Reflect.get({}, "a");\n', "apis/billing/src/main.ts", nest).includes("Reflect.get"));
  assert.deepEqual(findings("export const port = process.env.PORT;\n", "apis/billing/src/env.ts", nest), []);
  assert.ok(findings("export const port = process.env.PORT;\n", "apis/billing/src/main.ts", nest).includes("process.env"));
  assert.ok(findings("export const value = 1;\n", "apis/billing/src/hack.js", nest).includes("a .js file"));
  assert.ok(findings("export const value = 1;\n", "apis/billing/app/globals.css", nest).includes("a .css file"));
  assert.deepEqual(findings('import { Controller } from "@nestjs/common";\nexport const marker = Controller;\n', "apis/billing/src/app.controller.ts", nest), []);
  assert.ok(findings('import { Controller } from "@nestjs/common";\nexport const marker = Controller;\n', "screens/billing/src/index.ts", nest).includes("@nestjs/common"));
});

test("structural bans stay in force on every stack", () => {
  const dynamic = 'export const load = import("./other.ts");\n';
  const cross = 'import { health } from "../../../apis/billing/src/main.ts";\nexport const probe = health;\n';
  const ctor = 'export const value = ({}).constructor;\n';
  const timer = "export const handle = setTimeout(() => undefined, 0);\n";
  for (const stack of ["plain", "nextjs", "nestjs"]) {
    assert.ok(findings(dynamic, "screens/ledger/src/index.ts", stack).includes("a dynamic import()"), stack);
    assert.ok(findings(cross, "screens/ledger/app/page.tsx", stack).includes("../../../apis/billing/src/main.ts"), stack);
    assert.ok(findings(ctor, "apis/billing/src/index.ts", stack).includes("constructor"), stack);
    assert.ok(findings(timer, "apis/billing/src/index.ts", stack).includes("setTimeout"), stack);
    assert.ok(findings("export const value = globalThis;\n", "apis/billing/src/index.ts", stack).includes("globalThis"), stack);
  }
});

test("gate and cli source do not branch on a stack id", () => {
  const roots = [join(root, "platform/gate/src"), join(root, "packages/cli/src")];
  const files = roots.flatMap((dir) => listFiles(dir));
  assert.ok(files.length > 10);
  for (const file of files) {
    if (!file.endsWith(".ts")) continue;
    const text = readFileSync(file, "utf8");
    assert.equal(text.includes('"nextjs"') || text.includes("'nextjs'"), false, file);
    assert.equal(text.includes('"nestjs"') || text.includes("'nestjs'"), false, file);
  }
});

function writeTeam(dir: string, name: string, stack: string | undefined): void {
  const folder = join(dir, "config/teams", name);
  mkdirSync(folder, { recursive: true });
  const stackLine = stack === undefined ? "" : `stack: ${stack}\n`;
  writeFileSync(join(folder, "team.yaml"), `team: ${name}\n${stackLine}extra_checks: []\ntools: []\n`);
}

function writeTsconfig(dir: string, area: string, base: string, options: Record<string, unknown>): void {
  const folder = join(dir, area);
  mkdirSync(folder, { recursive: true });
  writeFileSync(
    join(folder, "tsconfig.json"),
    `${JSON.stringify({ extends: base, compilerOptions: options }, null, 2)}\n`,
  );
}

function listFiles(dir: string): string[] {
  const found: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) found.push(...listFiles(path));
    else found.push(path);
  }
  return found;
}
