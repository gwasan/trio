import assert from "node:assert/strict";
import { test } from "node:test";

import fc from "fast-check";

import { watchPropertyFile } from "./property-locks.ts";
import { stackProfiles, type AreaRules, type StackProfile } from "../src/stack-profile.ts";
import { analyzeTeamFiles } from "../src/team-source.ts";

watchPropertyFile();

const SEED = 20261216;
const RUNS = 100;

type Area = "apis" | "screens";
type Use = "none" | "process.env" | "process.exit" | "Reflect.metadata" | "Reflect.get" | "setTimeout" | "globalThis";

type Sample = {
  readonly stack: string;
  readonly area: Area;
  readonly relative: string;
  readonly use: Use;
  readonly reflectImport: boolean;
};

const profiles = stackProfiles();
const plain = profiles.get("plain");
if (plain === undefined) throw new Error("Fix: config/stacks/plain.yaml is missing.");

test("stack profile accepts a path only when the profile lists it", () => {
  assert.equal(SEED, 20261216);
  assert.ok(RUNS >= 100);
  const word = fc.array(fc.constantFrom(..."abcdefghij"), { minLength: 1, maxLength: 6 }).map((chars) => chars.join(""));
  const generated = fc
    .tuple(fc.constantFrom("", "src", "app", "public"), word, fc.constantFrom(".ts", ".tsx", ".js", ".mjs", ".css", ".svg", ".cjs"))
    .map(([folder, name, extension]) => (folder === "" ? `${name}${extension}` : `${folder}/${name}${extension}`));
  const sample = fc.record({
    stack: fc.constantFrom(...profiles.keys()),
    area: fc.constantFrom("apis" as const, "screens" as const),
    relative: fc.oneof(
      fc.constantFrom(
        "src/env.ts",
        "src/main.ts",
        "src/index.ts",
        "app/page.tsx",
        "next.config.mjs",
        "next.config.js",
        "src/hack.js",
        "app/globals.css",
        "app/home.module.css",
        "app/mark.svg",
        "public/icon.png",
        "public/favicon.ico",
        "fonts/text.woff2",
        "src/leak.cjs",
        "src/note.md",
        "seed.json",
        "note.yaml",
      ),
      generated,
    ),
    use: fc.constantFrom(
      "none" as const,
      "process.env" as const,
      "process.exit" as const,
      "Reflect.metadata" as const,
      "Reflect.get" as const,
      "setTimeout" as const,
      "globalThis" as const,
    ),
    reflectImport: fc.boolean(),
  });
  const drawn = fc.sample(sample, { seed: SEED, numRuns: RUNS });
  assert.equal(drawn.length, RUNS);
  const stackByFile = new Map<string, string>();
  const files = drawn.map((value, index) => {
    const fileRel = `${value.area}/c${index}/${value.relative}`;
    stackByFile.set(fileRel, value.stack);
    return { fileRel, text: textFor(value) };
  });
  const findings = analyzeTeamFiles(files, [], [], (fileRel) => stackByFile.get(fileRel) ?? plain.id);
  for (const [index, value] of drawn.entries()) {
    const fileRel = files[index]?.fileRel;
    if (fileRel === undefined) throw new Error(`missing sample ${index}`);
    const expected = profileAllows(plain, profiles.get(value.stack) ?? plain, value);
    const actualFindings = findings.get(fileRel) ?? [];
    const actual = actualFindings.length === 0;
    assert.equal(
      actual,
      expected,
      `${value.stack} ${value.area} ${value.relative} ${value.use} reflect=${value.reflectImport} expected ${expected} got ${actual}: ${actualFindings.join(" | ")}`,
    );
  }
});

function textFor(sample: Sample): string {
  const body: Record<Use, string> = {
    none: "export const value = 1;\n",
    "process.env": "export const host = process.env.HOST;\n",
    "process.exit": "export const code = process.exit(0);\n",
    "Reflect.metadata": 'export const meta = Reflect.metadata("design:type", String);\n',
    "Reflect.get": 'export const value = Reflect.get({}, "a");\n',
    setTimeout: "export const handle = setTimeout(() => undefined, 0);\n",
    globalThis: "export const value = globalThis;\n",
  };
  const line = body[sample.use];
  if (sample.use === "Reflect.metadata" && sample.reflectImport) return `import "reflect-metadata";\n${line}`;
  return line;
}

function profileAllows(fallback: StackProfile, profile: StackProfile, sample: Sample): boolean {
  const rules = profile.area === "both" || profile.area === sample.area ? profile.rules : fallback.rules;
  const slash = sample.relative.lastIndexOf("/");
  const base = slash === -1 ? sample.relative : sample.relative.slice(slash + 1);
  const matched = longestSuffix(base, [
    ...rules.assetExtensions,
    ...rules.rootExtensions,
    ...rules.dataExtensions,
    ...rules.sourceExtensions,
  ]);
  if (matched === undefined) return false;
  if (rules.dataExtensions.includes(matched) || rules.assetExtensions.includes(matched)) return true;
  const nested = slash !== -1;
  const root = !nested && rules.rootExtensions.includes(matched);
  const source = rules.sourceExtensions.includes(matched);
  if (!root && !source) return false;
  if (sample.use === "setTimeout" || sample.use === "globalThis") return false;
  const imported = sample.use === "Reflect.metadata" && sample.reflectImport;
  if (imported && !importListed(rules, "reflect-metadata")) return false;
  if (sample.use === "none") return true;
  if (sample.use === "process.env") return builtinListed(rules, sample.relative, "process.env.HOST", false);
  if (sample.use === "process.exit") return builtinListed(rules, sample.relative, "process.exit", false);
  if (sample.use === "Reflect.metadata") return builtinListed(rules, sample.relative, "Reflect.metadata", imported);
  return builtinListed(rules, sample.relative, "Reflect.get", false);
}

function longestSuffix(base: string, extensions: readonly string[]): string | undefined {
  let found: string | undefined;
  for (const extension of extensions) {
    if (!base.endsWith(extension)) continue;
    if (found === undefined || extension.length > found.length) found = extension;
  }
  return found;
}

function importListed(rules: AreaRules, specifier: string): boolean {
  if (rules.importExact.includes(specifier)) return true;
  return rules.importPrefixes.some((prefix) =>
    prefix.endsWith("/") ? specifier.startsWith(prefix) : specifier === prefix || specifier.startsWith(`${prefix}/`),
  );
}

function builtinListed(rules: AreaRules, relative: string, qualified: string, imported: boolean): boolean {
  return rules.builtins.some((rule) => {
    if (rule.files.length > 0 && !rule.files.includes(relative)) return false;
    if (rule.whenImports.length > 0 && !imported) return false;
    if (rule.member !== undefined) {
      const prefix = `${rule.binding}.${rule.member}`;
      if (qualified === prefix || qualified.startsWith(`${prefix}.`)) return true;
    }
    return rule.members.some((member) => qualified === `${rule.binding}.${member}`);
  });
}
