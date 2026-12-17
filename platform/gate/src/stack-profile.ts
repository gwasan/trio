import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { parse } from "yaml";

import { stackAdapters, type StackAdapter } from "./stack-adapters.ts";

export type FileClass = "source" | "data" | "asset" | "root" | "reject";

export type BuiltinRule = {
  readonly binding: string;
  readonly member: string | undefined;
  readonly members: readonly string[];
  readonly files: readonly string[];
  readonly whenImports: readonly string[];
};

export type CompilerOption = {
  readonly name: string;
  readonly values: readonly (string | boolean)[];
};

export type StackCommand = {
  readonly command: string;
  readonly args: readonly string[];
  readonly globs: readonly string[];
};

export type AreaRules = {
  readonly sourceExtensions: readonly string[];
  readonly dataExtensions: readonly string[];
  readonly assetExtensions: readonly string[];
  readonly rootExtensions: readonly string[];
  readonly buildOutput: readonly string[];
  readonly entries: {
    readonly required: readonly string[];
    readonly oneOf: readonly string[];
  };
  readonly publicEntries: {
    readonly files: readonly string[];
    readonly directories: readonly string[];
  };
  readonly extraScripts: Readonly<Record<string, string>>;
  readonly importExact: readonly string[];
  readonly importPrefixes: readonly string[];
  readonly builtins: readonly BuiltinRule[];
  readonly compilerOptions: readonly CompilerOption[];
  readonly test: StackCommand;
  readonly lint: StackCommand;
  readonly typecheck: StackCommand;
  readonly build: StackCommand;
};

export type StackProfile = {
  readonly id: string;
  readonly area: "api" | "web" | "both";
  readonly adapter: string | undefined;
  readonly rules: AreaRules;
};

const cache = new Map<string, ReadonlyMap<string, StackProfile>>();

export function stacksDirectory(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let hop = 0; hop < 8; hop += 1) {
    if (existsSync(join(dir, "config/stacks/plain.yaml"))) return join(dir, "config/stacks");
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error("Fix: config/stacks/plain.yaml is missing. Stack profiles are platform configuration.");
}

export function stackProfiles(): ReadonlyMap<string, StackProfile> {
  const dir = stacksDirectory();
  const hit = cache.get(dir);
  if (hit !== undefined) return hit;
  const loaded = loadStackDirectory(dir, stackAdapters);
  cache.set(dir, loaded);
  return loaded;
}

export function loadStackDirectory(
  dir: string,
  adapters: Readonly<Record<string, StackAdapter>> = stackAdapters,
): ReadonlyMap<string, StackProfile> {
  if (!existsSync(dir)) {
    throw new Error(`Fix: ${dir} is missing. Add one YAML file per stack profile.`);
  }
  const profiles = new Map<string, StackProfile>();
  for (const name of readdirSync(dir).sort()) {
    if (!name.endsWith(".yaml")) continue;
    const file = join(dir, name);
    profiles.set(basename(name, ".yaml"), parseStackProfile(file, readFileSync(file, "utf8"), adapters));
  }
  if (!profiles.has("plain")) {
    throw new Error("Fix: config/stacks/plain.yaml is missing. The plain profile is the default stack.");
  }
  return profiles;
}

export function parseStackProfile(
  file: string,
  text: string,
  adapters: Readonly<Record<string, StackAdapter>> = stackAdapters,
): StackProfile {
  let document: unknown;
  try {
    document = parse(text);
  } catch (error) {
    const detail = error instanceof Error ? error.message : "unreadable";
    throw new Error(`Fix: ${file} is not valid YAML (${detail}).`);
  }
  const record = mapping(document, file, "the document");
  const id = basename(file, ".yaml");
  const declared = requiredString(record, "id", file);
  if (declared !== id) {
    throw new Error(`Fix: ${file} id must be ${id}. The file name is the profile id.`);
  }
  const area = requiredString(record, "area", file);
  if (area !== "api" && area !== "web" && area !== "both") {
    throw new Error(`Fix: ${file} area must be api, web, or both.`);
  }
  const adapter = optionalString(record, "adapter", file);
  if (adapter !== undefined && adapters[adapter] === undefined) {
    throw new Error(
      `Fix: ${file} sets adapter ${adapter}, and platform/gate/src/stack-adapters.ts does not register it. Add one adapter or remove the field.`,
    );
  }
  const imports = mapping(record.imports, file, "imports");
  const entries = mapping(record.entries, file, "entries");
  const publicEntries = mapping(record.public_entries, file, "public_entries");
  const rules: AreaRules = {
    sourceExtensions: stringList(record, "source_extensions", file),
    dataExtensions: stringList(record, "data_extensions", file),
    assetExtensions: stringList(record, "asset_extensions", file),
    rootExtensions: stringList(record, "root_extensions", file),
    buildOutput: buildOutputList(record.build_output, file),
    entries: {
      required: stringList(entries, "required", file),
      oneOf: stringList(entries, "one_of_directories", file),
    },
    publicEntries: {
      files: stringList(publicEntries, "files", file),
      directories: stringList(publicEntries, "directories", file),
    },
    extraScripts: extraScripts(record.extra_scripts, file),
    importExact: stringList(imports, "exact", file),
    importPrefixes: stringList(imports, "prefixes", file),
    builtins: builtinList(record.builtins, file),
    compilerOptions: compilerList(record.compiler_options, file),
    test: commandOf(record.test, file, "test"),
    lint: commandOf(record.lint, file, "lint"),
    typecheck: commandOf(record.typecheck, file, "typecheck"),
    build: commandOf(record.build, file, "build"),
  };
  for (const path of [...rules.entries.required, ...rules.builtins.flatMap((rule) => rule.files)]) {
    if (path.includes("..")) throw new Error(`Fix: ${file} path ${path} must stay inside the team folder.`);
  }
  const publicFiles = rules.publicEntries.files;
  if (publicFiles.length !== 1 || publicFiles[0] !== "src/public.ts" || rules.publicEntries.directories.length !== 0) {
    throw new Error(`Fix: ${file} public_entries must list exactly src/public.ts and no directories. Every package exposes that one file.`);
  }
  return { id, area, adapter, rules };
}

const APP_PATH = /^(?:template\/fixtures\/demo\/)?apps\/([^/]+)\/(api|web)\/(.+)$/;

/** True when relativePath is a build_output path of that package, or a file inside one. */
export function isDeclaredBuildOutput(root: string, relativePath: string): boolean {
  const rel = relativePath.replaceAll("\\", "/").replace(/^\.\//, "");
  const match = APP_PATH.exec(rel);
  const team = match?.[1];
  const area = match?.[2];
  const rest = match?.[3];
  if (team === undefined || rest === undefined || (area !== "api" && area !== "web")) return false;
  let outputs: readonly string[];
  try {
    outputs = areaRules(readTeamStack(root, team, area), area).buildOutput;
  } catch {
    return false;
  }
  return outputs.some((output) => rest === output || rest.startsWith(`${output}/`));
}

export function areaRules(stackId: string, area: "api" | "web"): AreaRules {
  const profiles = stackProfiles();
  const plain = profiles.get("plain");
  if (plain === undefined) throw new Error("Fix: config/stacks/plain.yaml is missing.");
  const profile = profiles.get(stackId) ?? plain;
  if (profile.area === "both" || profile.area === area) return profile.rules;
  return plain.rules;
}

export function classify(relativePath: string, rules: AreaRules): FileClass {
  const slash = relativePath.lastIndexOf("/");
  const base = slash === -1 ? relativePath : relativePath.slice(slash + 1);
  const known = [
    ...rules.assetExtensions,
    ...rules.rootExtensions,
    ...rules.dataExtensions,
    ...rules.sourceExtensions,
  ];
  const extension = longestExtension(base, known);
  if (extension === undefined) return "reject";
  if (rules.dataExtensions.includes(extension)) return "data";
  if (rules.assetExtensions.includes(extension)) return "asset";
  const nested = slash !== -1;
  if (!nested && rules.rootExtensions.includes(extension)) return "root";
  if (rules.sourceExtensions.includes(extension)) return "source";
  return "reject";
}

export function builtinsForFile(rules: AreaRules, relativePath: string): readonly BuiltinRule[] {
  return rules.builtins.filter((rule) => rule.files.length === 0 || rule.files.includes(relativePath));
}

export function builtinPermits(
  rules: readonly BuiltinRule[],
  imported: ReadonlySet<string>,
  qualified: string,
): boolean {
  for (const rule of rules) {
    if (rule.whenImports.some((specifier) => !imported.has(specifier))) continue;
    if (rule.member !== undefined) {
      const prefix = `${rule.binding}.${rule.member}`;
      if (qualified === prefix || qualified.startsWith(`${prefix}.`)) return true;
    }
    for (const member of rule.members) {
      if (qualified === `${rule.binding}.${member}`) return true;
    }
  }
  return false;
}

export function prefixMatches(specifier: string, prefix: string): boolean {
  if (prefix.endsWith("/")) return specifier.startsWith(prefix);
  return specifier === prefix || specifier.startsWith(`${prefix}/`);
}

export function specifierMatches(specifier: string, exact: readonly string[], prefixes: readonly string[]): boolean {
  if (exact.includes(specifier)) return true;
  return prefixes.some((prefix) => prefixMatches(specifier, prefix));
}

export function builtinHint(rules: AreaRules, relative: string, name: string): string | undefined {
  if (name === "process" || name.startsWith("process.")) {
    const rule = rules.builtins.find((item) => item.binding === "process" && item.member === "env");
    if (rule === undefined) return "This stack does not allow process.";
    if (name === "process.env" || name.startsWith("process.env.")) {
      if (rule.files.includes(relative)) return undefined;
      return `This stack allows process.env only in ${rule.files.join(" or ")}.`;
    }
    return `Only process.env is allowed, and only in ${rule.files.join(" or ")}.`;
  }
  if (name === "Reflect" || name.startsWith("Reflect.")) {
    const rule = rules.builtins.find((item) => item.binding === "Reflect");
    if (rule === undefined) return "This stack does not allow Reflect.";
    const members = rule.members.join(", ");
    const via = rule.whenImports.length > 0 ? ` in a file that imports ${rule.whenImports.join(" and ")}` : "";
    const where = rule.files.length > 0 ? ` (${rule.files.join(" or ")})` : "";
    return `This stack allows Reflect members ${members} only${via}${where}.`;
  }
  return undefined;
}

export type PackageArea = "api" | "web";

type DeclaredStacks =
  | { readonly kind: "absent" }
  | { readonly kind: "string"; readonly id: string }
  | { readonly kind: "areas"; readonly web?: string; readonly api?: string }
  | { readonly kind: "invalid" };

export function readTeamStack(root: string, team: string, area: PackageArea): string {
  const declared = declaredStacks(root, team);
  const id = declared.kind === "string" ? declared.id : declared.kind === "areas" ? declared[area] : undefined;
  if (id === undefined) return "plain";
  return profileApplies(id, area) ? id : "plain";
}

export function declaredStacks(root: string, team: string): DeclaredStacks {
  const file = join(root, "config/teams", team, "team.yaml");
  if (!existsSync(file)) return { kind: "absent" };
  let document: unknown;
  try {
    document = parse(readFileSync(file, "utf8"));
  } catch {
    return { kind: "invalid" };
  }
  if (typeof document !== "object" || document === null || !("stack" in document)) return { kind: "absent" };
  return parseStackValue((document as { stack?: unknown }).stack);
}

export function profileApplies(id: string, area: PackageArea): boolean {
  const profile = stackProfiles().get(id);
  if (profile === undefined) return false;
  return profile.area === "both" || profile.area === area;
}

export function teamStackProblems(root: string): string[] {
  const problems: string[] = [];
  const teamsDir = join(root, "config/teams");
  if (!existsSync(teamsDir)) return problems;
  const ids = [...stackProfiles().keys()].sort();
  const listed = ids.join(", ");
  for (const team of readdirSync(teamsDir).sort()) {
    const declared = declaredStacks(root, team);
    const file = `config/teams/${team}/team.yaml`;
    if (declared.kind === "absent") continue;
    if (declared.kind === "invalid") {
      problems.push(`Fix: ${file} stack must be a profile id or one profile per area (web and api).`);
      continue;
    }
    if (declared.kind === "string") {
      if (!ids.includes(declared.id)) {
        problems.push(`Fix: ${file} stack must name a file in config/stacks/. Profiles: ${listed}.`);
      }
      continue;
    }
    for (const area of ["web", "api"] as const) {
      const id = declared[area];
      if (id === undefined) continue;
      if (!ids.includes(id)) {
        problems.push(`Fix: ${file} stack.${area} must name a file in config/stacks/. Profiles: ${listed}.`);
        continue;
      }
      if (!profileApplies(id, area)) {
        const profile = stackProfiles().get(id);
        problems.push(`Fix: ${file} stack.${area} is ${id}, which applies to ${profile?.area}. Name a ${area} profile.`);
      }
    }
  }
  return problems;
}

function parseStackValue(stack: unknown): DeclaredStacks {
  if (typeof stack === "string" && stack !== "") return { kind: "string", id: stack };
  if (typeof stack !== "object" || stack === null || Array.isArray(stack)) return { kind: "invalid" };
  const record = stack as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length === 0 || keys.some((key) => key !== "web" && key !== "api")) return { kind: "invalid" };
  const web = record.web;
  const api = record.api;
  if (web !== undefined && (typeof web !== "string" || web === "")) return { kind: "invalid" };
  if (api !== undefined && (typeof api !== "string" || api === "")) return { kind: "invalid" };
  return {
    kind: "areas",
    ...(typeof web === "string" ? { web } : {}),
    ...(typeof api === "string" ? { api } : {}),
  };
}

function buildOutputList(value: unknown, file: string): string[] {
  if (!Array.isArray(value)) {
    throw new Error(`Fix: ${file} build_output must be a list of paths relative to the package root.`);
  }
  return value.map((item) => {
    if (typeof item !== "string" || !/^(?:\.?[A-Za-z0-9_-]+)(?:\.[A-Za-z0-9_-]+)*(?:\/(?:\.?[A-Za-z0-9_-]+)(?:\.[A-Za-z0-9_-]+)*)*$/.test(item)) {
      throw new Error(`Fix: ${file} build_output entries are paths relative to the package root, such as .next or dist.`);
    }
    return item;
  });
}

function longestExtension(base: string, extensions: readonly string[]): string | undefined {
  let found: string | undefined;
  for (const extension of extensions) {
    if (!base.endsWith(extension)) continue;
    if (found === undefined || extension.length > found.length) found = extension;
  }
  return found;
}

function mapping(value: unknown, file: string, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`Fix: ${file} ${label} must be a mapping.`);
  }
  return value as Record<string, unknown>;
}

function requiredString(record: Record<string, unknown>, key: string, file: string): string {
  const value = record[key];
  if (typeof value !== "string" || value === "") throw new Error(`Fix: ${file} ${key} must be a string.`);
  return value;
}

function optionalString(record: Record<string, unknown>, key: string, file: string): string | undefined {
  if (!(key in record) || record[key] === undefined) return undefined;
  const value = record[key];
  if (typeof value !== "string" || value === "") throw new Error(`Fix: ${file} ${key} must be a string.`);
  return value;
}

function stringList(record: Record<string, unknown>, key: string, file: string): string[] {
  const value = record[key];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new Error(`Fix: ${file} ${key} must be a list of strings.`);
  }
  return value as string[];
}

function builtinList(value: unknown, file: string): BuiltinRule[] {
  if (!Array.isArray(value)) throw new Error(`Fix: ${file} builtins must be a list.`);
  return value.map((item) => {
    const record = mapping(item, file, "builtins item");
    const binding = requiredString(record, "binding", file);
    const member = optionalString(record, "member", file);
    const members = "members" in record ? stringList(record, "members", file) : [];
    const files = "files" in record ? stringList(record, "files", file) : [];
    const whenImports = "when_imports" in record ? stringList(record, "when_imports", file) : [];
    return { binding, member, members, files, whenImports };
  });
}

function compilerList(value: unknown, file: string): CompilerOption[] {
  if (!Array.isArray(value)) throw new Error(`Fix: ${file} compiler_options must be a list.`);
  return value.map((item) => {
    const record = mapping(item, file, "compiler_options item");
    const name = requiredString(record, "name", file);
    const values = record.values;
    if (!Array.isArray(values) || values.length === 0 || values.some((entry) => typeof entry !== "string" && typeof entry !== "boolean")) {
      throw new Error(`Fix: ${file} compiler_options.${name} values must be strings or booleans.`);
    }
    return { name, values: values as (string | boolean)[] };
  });
}

function extraScripts(value: unknown, file: string): Readonly<Record<string, string>> {
  if (value === undefined) return {};
  const record = mapping(value, file, "extra_scripts");
  const scripts: Record<string, string> = {};
  for (const [key, script] of Object.entries(record)) {
    if (!/^[a-z][a-z0-9:-]*$/.test(key)) {
      throw new Error(`Fix: ${file} extra_scripts key ${key} is not a script name.`);
    }
    if (typeof script !== "string" || script === "") {
      throw new Error(`Fix: ${file} extra_scripts.${key} must be a string.`);
    }
    scripts[key] = script;
  }
  return scripts;
}

function commandOf(value: unknown, file: string, label: string): StackCommand {
  const record = mapping(value, file, label);
  const command = requiredString(record, "command", file);
  const args = stringList(record, "args", file);
  const patterns = "globs" in record ? stringList(record, "globs", file) : [];
  return { command, args, globs: patterns };
}

export function commandScript(command: StackCommand): string {
  if (command.globs.length === 0) return [command.command, ...command.args].join(" ");
  const program = [
    'import { globSync } from "node:fs";',
    'import { spawnSync } from "node:child_process";',
    `const files = ${JSON.stringify([...command.globs])}.flatMap((pattern) => globSync(pattern));`,
    'if (files.length === 0) { console.error("Fix: the test runner found no test files."); process.exit(1); }',
    `const result = spawnSync(${JSON.stringify(command.command)}, ${JSON.stringify([...command.args])}.concat(files), { stdio: "inherit" });`,
    "process.exit(result.status ?? 1);",
  ].join(" ");
  return `node --input-type=module -e ${JSON.stringify(program)}`;
}

export function expectedScripts(rules: AreaRules): Readonly<Record<string, string>> {
  return {
    test: commandScript(rules.test),
    lint: commandScript(rules.lint),
    typecheck: commandScript(rules.typecheck),
    build: commandScript(rules.build),
    ...rules.extraScripts,
  };
}
