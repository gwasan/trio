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
import { dynamicBypassProblems } from "../src/check-dynamic.ts";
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
  assert.equal(next?.area, "web");
  assert.deepEqual(next?.rules.buildOutput, [".next", "next-env.d.ts", "out"]);
  assert.deepEqual(profiles.get("nestjs")?.rules.buildOutput, ["dist"]);
  assert.deepEqual(profiles.get("plain")?.rules.buildOutput, []);
  assert.deepEqual(next?.rules.assetExtensions, [".css", ".module.css", ".svg", ".png", ".ico", ".woff2"]);
  assert.deepEqual(next?.rules.rootExtensions, [".js", ".mjs"]);
  assert.deepEqual(next?.rules.entries.oneOf, ["app", "pages"]);
  const nest = profiles.get("nestjs");
  assert.equal(nest?.area, "api");
  assert.deepEqual(nest?.rules.assetExtensions, []);
  assert.deepEqual(nest?.rules.entries.required, ["src/index.ts", "src/main.ts", "src/public.ts"]);
  assert.equal(areaRules("nextjs", "api").rootExtensions.length, 0);
  assert.equal(areaRules("nestjs", "web").builtins.length, 0);
  assert.equal(areaRules("missing", "web").assetExtensions.length, 0);
  assert.equal(prefixMatches("react", "react"), true);
  assert.equal(prefixMatches("react/jsx-runtime", "react"), true);
  assert.equal(prefixMatches("react-dom", "react"), false);
  assert.equal(prefixMatches("@nestjs/common", "@nestjs/"), true);
});

test("a profile cannot widen the public file", () => {
  const plain = readFileSync(join(stacksDirectory(), "plain.yaml"), "utf8");
  const widened = plain.replace('files: ["src/public.ts"]', 'files: ["src/index.ts"]').replace("directories: []", 'directories: ["app"]');
  assert.throws(
    () => parseStackProfile("plain.yaml", widened),
    /Fix: plain\.yaml public_entries must list exactly src\/public\.ts/,
  );
});

test("build output paths stay relative to the package root", () => {
  const plain = readFileSync(join(stacksDirectory(), "plain.yaml"), "utf8");
  const escaped = plain.replace("build_output: []", 'build_output: ["../dist"]');
  assert.throws(
    () => parseStackProfile("plain.yaml", escaped),
    /Fix: plain\.yaml build_output entries are paths relative to the package root/,
  );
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
    assert.equal(readTeamStack(dir, "billing", "api"), "plain");
    assert.equal(readTeamStack(dir, "billing", "web"), "plain");
    assert.equal(readTeamStack(dir, "ledger", "api"), "plain");
    assert.equal(readTeamStack(dir, "ledger", "web"), "plain");
  } finally {
    deleteTempDir(dir);
  }
});

test("a mapping names one profile per area and a string still applies to its area", () => {
  const dir = temp();
  try {
    const folder = join(dir, "config/teams/payments");
    mkdirSync(folder, { recursive: true });
    writeFileSync(
      join(folder, "team.yaml"),
      "team: payments\nstack:\n  web: nextjs\n  api: nestjs\nextra_checks: []\ntools: []\ntargetRepos:\n  - name: payments\n    repo: example/payments\n    defaultBranch: main\n",
    );
    assert.equal(readTeamStack(dir, "payments", "web"), "nextjs");
    assert.equal(readTeamStack(dir, "payments", "api"), "nestjs");
    assert.deepEqual(teamStackProblems(dir), []);
    mkdirSync(join(dir, "apps/payments/web/src"), { recursive: true });
    mkdirSync(join(dir, "apps/payments/api/src"), { recursive: true });
    for (const relative of [
      "apps/payments/api/package.json",
      "apps/payments/api/tsconfig.json",
      "apps/payments/api/openapi.yaml",
      "apps/payments/api/src/index.ts",
      "apps/payments/web/package.json",
      "apps/payments/web/tsconfig.json",
      "apps/payments/web/src/index.ts",
      "config/teams/payments/routines.yaml",
      "specs/payments/.gitkeep",
    ]) {
      const path = join(dir, relative);
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(path, relative.endsWith(".gitkeep") ? "" : "{}\n");
    }
    const problems = layoutProblems(dir);
    assert.ok(problems.some((line) => line.includes("apps/payments/web") && line.includes("app, pages")), problems.join("\n"));
    assert.ok(problems.some((line) => line.includes("apps/payments/api/src/main.ts")), problems.join("\n"));
    writeFileSync(join(folder, "team.yaml"), "team: payments\nstack: nextjs\nextra_checks: []\ntools: []\n");
    assert.equal(readTeamStack(dir, "payments", "web"), "nextjs");
    assert.equal(readTeamStack(dir, "payments", "api"), "plain");
    writeFileSync(join(folder, "team.yaml"), "team: payments\nstack:\n  web: nestjs\nextra_checks: []\ntools: []\n");
    const mismatch = teamStackProblems(dir);
    assert.match(mismatch.join("\n"), /Fix: config\/teams\/payments\/team\.yaml stack\.web is nestjs, which applies to api/);
    const bin = checkJsonschemaBin(root);
    const schema = join(root, "config/schema/team.schema.json");
    writeFileSync(join(folder, "team.yaml"), "team: payments\nstack:\n  web: nextjs\n  api: nestjs\nextra_checks: []\ntools: []\ntargetRepos:\n  - name: payments\n    repo: example/payments\n    defaultBranch: main\n");
    const matched = validateSchema(bin, schema, join(folder, "team.yaml"));
    assert.equal(matched.ok, true, matched.message);
    writeFileSync(join(folder, "team.yaml"), "team: payments\nstack:\n  screen: nextjs\nextra_checks: []\ntools: []\ntargetRepos:\n  - name: payments\n    repo: example/payments\n    defaultBranch: main\n");
    const rejected = validateSchema(bin, schema, join(folder, "team.yaml"));
    assert.equal(rejected.ok, false, rejected.message);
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
    assert.ok(problems.some((line) => line.includes("apps/ledger/web") && line.includes("app, pages")));
    assert.ok(problems.some((line) => line.includes("apps/billing/api/src/main.ts")));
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
    writeTsconfig(dir, "apps/ledger/web", base, { jsx: "react-jsx" });
    writeTsconfig(dir, "apps/ledger/api", base, { jsx: "react-jsx" });
    writeTsconfig(dir, "apps/billing/api", base, { experimentalDecorators: true, emitDecoratorMetadata: true });
    writeTsconfig(dir, "apps/billing/web", base, { experimentalDecorators: true });
    writeTsconfig(dir, "apps/payments/web", base, { jsx: "react-jsx" });
    writeTsconfig(dir, "apps/ledger-bad/web", base, { jsx: "preserve" });
    writeTeam(dir, "ledger-bad", "nextjs");
    assert.deepEqual(inspectTsconfig(dir, join(dir, "apps/ledger/web/tsconfig.json")), []);
    assert.match(inspectTsconfig(dir, join(dir, "apps/ledger/api/tsconfig.json"))[0]?.message ?? "", /delete compilerOptions\.jsx/);
    assert.deepEqual(inspectTsconfig(dir, join(dir, "apps/billing/api/tsconfig.json")), []);
    assert.match(inspectTsconfig(dir, join(dir, "apps/billing/web/tsconfig.json"))[0]?.message ?? "", /delete compilerOptions\.experimentalDecorators/);
    assert.match(inspectTsconfig(dir, join(dir, "apps/payments/web/tsconfig.json"))[0]?.message ?? "", /delete compilerOptions\.jsx/);
    assert.match(inspectTsconfig(dir, join(dir, "apps/ledger-bad/web/tsconfig.json"))[0]?.message ?? "", /must be react-jsx/);
  } finally {
    deleteTempDir(dir);
  }
});

test("nextjs allows screen assets, root config, and process.env only in the boundary file", () => {
  const next = "nextjs";
  assert.deepEqual(findings("export const value = 1;\n", "apps/ledger/web/next.config.mjs", next), []);
  assert.deepEqual(findings("export const value = 1;\n", "apps/ledger/web/next.config.js", next), []);
  assert.ok(findings("export const value = 1;\n", "apps/ledger/web/src/hack.js", next).includes("a .js file"));
  assert.ok(findings("export const value = 1;\n", "apps/ledger/api/next.config.mjs", next).includes("a .mjs file"));
  for (const file of ["app/globals.css", "app/home.module.css", "app/mark.svg", "public/icon.png", "public/favicon.ico", "fonts/text.woff2"]) {
    assert.deepEqual(findings("export const host = process.env.HOST;\n", `apps/ledger/web/${file}`, next), [], file);
    assert.ok(findings("export const value = 1;\n", `apps/ledger/api/${file}`, next).length > 0, file);
    assert.ok(findings("export const value = 1;\n", `apps/payments/web/${file}`, "plain").length > 0, file);
  }
  assert.deepEqual(findings("export const host = process.env.HOST;\n", "apps/ledger/web/src/env.ts", next), []);
  assert.ok(findings("export const host = process.env.HOST;\n", "apps/ledger/web/app/page.tsx", next).includes("process.env"));
  assert.ok(findings("export const host = process.env.HOST;\n", "apps/ledger/api/src/env.ts", next).includes("process.env"));
  assert.ok(findings("export const host = process.env.HOST;\n", "apps/payments/web/src/env.ts", "plain").includes("process.env"));
  assert.ok(findings("export const code = process.exit(0);\n", "apps/ledger/web/src/env.ts", next).includes("process.exit"));
  assert.ok(findings('export const meta = Reflect.metadata("design:type", String);\n', "apps/ledger/web/src/index.ts", next).includes("Reflect.metadata"));
  assert.deepEqual(findings('import { Inter } from "next/font";\nexport const font = Inter;\n', "apps/ledger/web/app/page.tsx", next), []);
  assert.ok(findings('import { extra } from "react-dom-extra";\nexport const value = extra;\n', "apps/ledger/web/app/page.tsx", next).includes("react-dom-extra"));
  assert.equal(prefixMatches("react-dom/client", "react-dom"), true);
});

test("nestjs allows Reflect metadata only with the import, and no extra extensions", () => {
  const nest = "nestjs";
  const reflect = 'import "reflect-metadata";\nexport const meta = Reflect.metadata("design:type", String);\n';
  assert.deepEqual(findings(reflect, "apps/billing/api/src/main.ts", nest), []);
  assert.ok(findings('export const meta = Reflect.metadata("design:type", String);\n', "apps/billing/api/src/main.ts", nest).includes("Reflect.metadata"));
  assert.ok(findings(reflect, "apps/billing/web/src/main.ts", nest).length > 0);
  assert.ok(findings('import "reflect-metadata";\nexport const value = Reflect.get({}, "a");\n', "apps/billing/api/src/main.ts", nest).includes("Reflect.get"));
  assert.deepEqual(findings("export const port = process.env.PORT;\n", "apps/billing/api/src/env.ts", nest), []);
  assert.ok(findings("export const port = process.env.PORT;\n", "apps/billing/api/src/main.ts", nest).includes("process.env"));
  assert.ok(findings("export const value = 1;\n", "apps/billing/api/src/hack.js", nest).includes("a .js file"));
  assert.ok(findings("export const value = 1;\n", "apps/billing/api/app/globals.css", nest).includes("a .css file"));
  assert.deepEqual(findings('import { Controller } from "@nestjs/common";\nexport const marker = Controller;\n', "apps/billing/api/src/app.controller.ts", nest), []);
  assert.ok(findings('import { Controller } from "@nestjs/common";\nexport const marker = Controller;\n', "apps/billing/web/src/index.ts", nest).includes("@nestjs/common"));
});

test("each stack exposes only src/public.ts", () => {
  for (const profile of stackProfiles().values()) {
    assert.deepEqual(profile.rules.publicEntries, { files: ["src/public.ts"], directories: [] }, profile.id);
  }
  const stackFor = (file: string): string => {
    if (file.includes("/billing/")) return "nestjs";
    if (file.includes("/payments/")) return "nextjs";
    return "plain";
  };
  const from = "apps/ledger/web/src/index.ts";
  const pass = [
    "../../../catalog/api/src/public.ts",
    "../../../catalog/web/src/public.ts",
    "../../../billing/api/src/public.ts",
    "../../../billing/web/src/public.ts",
    "../../../payments/api/src/public.ts",
    "../../../payments/web/src/public.ts",
  ];
  const fail = [
    "../../../payments/web/app/lib/secret.ts",
    "../../../payments/web/app/api/admin/route.ts",
    "../../../payments/web/pages/admin.tsx",
    "../../../billing/api/src/main.ts",
    "../../../billing/api/src/app.module.ts",
    "../../../catalog/api/src/index.ts",
  ];
  for (const specifier of pass) {
    const names = teamSourceFindings(`import {} from "${specifier}";\nexport const probe = 1;\n`, from, [], [], stackFor);
    assert.equal(names.includes(specifier), false, specifier);
  }
  for (const specifier of fail) {
    const names = teamSourceFindings(`import { hidden } from "${specifier}";\nexport const probe = hidden;\n`, from, [], [], stackFor);
    assert.equal(names.includes(specifier), true, specifier);
  }
});

test("a deep import of app internals, main.ts, or app.module.ts fails with a Fix", () => {
  const dir = temp();
  try {
    writeTeam(dir, "ledger", undefined);
    writeTeam(dir, "payments", "nextjs");
    writeTeam(dir, "billing", "nestjs");
    const from = join(dir, "apps/ledger/web/src/index.ts");
    mkdirSync(join(from, ".."), { recursive: true });
    writeFileSync(
      from,
      [
        'import {} from "../../../payments/web/src/public.ts";',
        'import {} from "../../../billing/api/src/public.ts";',
        'import {} from "../../../catalog/api/src/public.ts";',
        'import { hidden } from "../../../payments/web/app/lib/secret.ts";',
        'import { hidden } from "../../../payments/web/app/api/admin/route.ts";',
        'import { hidden } from "../../../billing/api/src/main.ts";',
        'import { hidden } from "../../../billing/api/src/app.module.ts";',
        "export const probe = hidden;",
        "",
      ].join("\n"),
    );
    const problems = dynamicBypassProblems(dir);
    const text = problems.join("\n");
    for (const specifier of [
      "../../../payments/web/app/lib/secret.ts",
      "../../../payments/web/app/api/admin/route.ts",
      "../../../billing/api/src/main.ts",
      "../../../billing/api/src/app.module.ts",
    ]) {
      assert.match(text, new RegExp(`Fix:.*${specifier.replaceAll(".", "\\.")}`), specifier);
    }
    assert.equal(problems.some((line) => /uses \S*src\/public\.ts/.test(line)), false);
  } finally {
    deleteTempDir(dir);
  }
});

test("structural bans stay in force on every stack", () => {
  const dynamic = 'export const load = import("./other.ts");\n';
  const cross = 'import { health } from "../../../billing/api/src/env.ts";\nexport const probe = health;\n';
  const ctor = 'export const value = ({}).constructor;\n';
  const timer = "export const handle = setTimeout(() => undefined, 0);\n";
  for (const stack of ["plain", "nextjs", "nestjs"]) {
    assert.ok(findings(dynamic, "apps/ledger/web/src/index.ts", stack).includes("a dynamic import()"), stack);
    assert.ok(findings(cross, "apps/ledger/web/app/page.tsx", stack).includes("../../../billing/api/src/env.ts"), stack);
    assert.ok(findings(ctor, "apps/billing/api/src/index.ts", stack).includes("constructor"), stack);
    assert.ok(findings(timer, "apps/billing/api/src/index.ts", stack).includes("setTimeout"), stack);
    assert.ok(findings(timer, "apps/ledger/web/src/env.ts", stack).includes("setTimeout"), stack);
    assert.ok(findings(timer, "apps/billing/api/src/env.ts", stack).includes("setTimeout"), stack);
    assert.ok(findings("export const value = globalThis;\n", "apps/billing/api/src/index.ts", stack).includes("globalThis"), stack);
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

test("the old layout names the folder to move to", () => {
  const dir = createTempDir("trio-old-layout-");
  try {
    mkdirSync(join(dir, "apis/payments"), { recursive: true });
    mkdirSync(join(dir, "screens/ledger"), { recursive: true });
    const problems = layoutProblems(dir).join("\n");
    assert.match(problems, /Fix: apis\/payments is the old layout\. Move it to apps\/payments\/api\./);
    assert.match(problems, /Fix: screens\/ledger is the old layout\. Move it to apps\/ledger\/web\./);
  } finally {
    deleteTempDir(dir);
  }
});

test("the shipped nextjs and nestjs scaffolds do not call timers", () => {
  const banned = /\b(?:setTimeout|setInterval|setImmediate)\b/;
  for (const stack of ["nextjs", "nestjs"]) {
    const dir = join(root, "config/stacks", stack);
    const files = listFiles(dir).filter((file) => /\.(?:ts|tsx|js|mjs)$/.test(file));
    assert.ok(files.length > 0, stack);
    for (const file of files) {
      assert.equal(banned.test(readFileSync(file, "utf8")), false, file);
    }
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
