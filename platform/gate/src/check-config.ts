import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { runCheckJsonschema } from "./schema-check.ts";

import {
  asConfigMap,
  formatConfigError,
  keyPosition,
  mapChild,
  parseConfigText,
  renderConfigFailure,
  unknownKeyErrors,
  type ParsedConfig,
} from "../../agent-runtime/src/config-error.ts";
import {
  defaultRetryLimit,
  mermaidEdges,
  moveRules,
  retryLimitMax,
  retryLimitMin,
  stateFromMermaidName,
  states,
} from "../../agent-runtime/src/state-machine.ts";
import { loadTeamRoutines } from "../../agent-runtime/src/start.ts";

import { BUILT_IN_ADAPTERS, isBuiltInAdapter, isModulePath, isRegisteredProvider } from "../../agent-runtime/src/providers.ts";
import { findSecretValues } from "./identities.ts";
import { unreachableTransitions } from "./transition-graph.ts";
import { isDirectRun } from "./is-main.ts";
import { repoRoot } from "./repo-root.ts";
import { teamStackProblems } from "./stack-profile.ts";
import { approvedTeams } from "./teams.ts";

const overlayKeys = new Set(["team", "extra_checks", "tools", "model_ladders", "stack", "targetRepos"]);

const defaultLadder = ["global.zai.glm-5.3"] as const;

export function checkJsonschemaBin(root: string): string {
  const local = join(root, ".venv/bin/check-jsonschema");
  if (existsSync(local)) return local;
  const framework = join(repoRoot(import.meta.url), ".venv/bin/check-jsonschema");
  if (existsSync(framework)) return framework;
  const found = spawnSync("bash", ["-lc", "command -v check-jsonschema"], { encoding: "utf8" });
  const path = found.stdout.trim();
  if (found.status === 0 && path !== "") return path;
  const venv = spawnSync("python3", ["-m", "venv", join(root, ".venv")], { cwd: root, stdio: "inherit" });
  if (venv.status !== 0) {
    throw new Error("Fix: install Python 3 so the gate can create .venv and install check-jsonschema.");
  }
  const pip = spawnSync(
    join(root, ".venv/bin/pip"),
    ["install", "-r", join(root, "platform/gate/requirements.txt")],
    { cwd: root, stdio: "inherit" },
  );
  if (pip.status !== 0) {
    throw new Error("Fix: pip install -r platform/gate/requirements.txt failed. check-jsonschema is required.");
  }
  return local;
}

export type SchemaCheck = {
  readonly ok: boolean;
  readonly message: string;
};

export function validateSchema(bin: string, schema: string, file: string): SchemaCheck {
  const parsed = readConfig(file);
  if (parsed.errors.length > 0) return { ok: false, message: parsed.errors.join("\n") };
  const schemaNode = readSchema(schema);
  const positional =
    parsed.text === undefined
      ? []
      : schemaKeyProblems(file, parsed.text, parsed.node, schemaNode, schemaNode, "the document");
  const result = runCheckJsonschema(bin, schema, file);
  if (result.status === 0 && positional.length === 0) return { ok: true, message: "" };
  const lines = schemaLines(file, schemaNode, result.stdout ?? "").filter(
    (line) => !line.includes("must not include an unknown key"),
  );
  const messages = [...positional, ...lines];
  return { ok: false, message: messages.length > 0 ? messages.join("\n") : `Fix: ${file} does not match its schema.` };
}

/** Unknown keys for one document. The key and its value are not copied into the message. */
export function unknownSchemaKeys(schemaFile: string, file: string, text: string): string[] {
  const parsed = parseConfigText(file, text);
  if (parsed.errors.length > 0 || parsed.node === null) return parsed.errors;
  const schema = readSchema(schemaFile);
  return schemaKeyProblems(file, text, parsed.node, schema, schema, "the document");
}

function readConfig(file: string): ParsedConfig & { text?: string } {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    return { errors: [renderConfigFailure(error)], node: null, value: undefined };
  }
  return { ...parseConfigText(file, text), text };
}

type SchemaNode = Record<string, unknown>;

type SchemaFailure = {
  path?: string;
  message?: string;
  best_deep_match?: { path?: string; message?: string };
  sub_errors?: SchemaFailure[];
};

function readSchema(schemaFile: string): SchemaNode {
  try {
    return JSON.parse(readFileSync(schemaFile, "utf8")) as SchemaNode;
  } catch {
    return {};
  }
}

function schemaLines(file: string, schema: SchemaNode, stdout: string): string[] {
  return schemaErrors(stdout).flatMap((error) =>
    leaves(error).map(
      (leaf) =>
        `Fix: ${file} ${displayPointer(leaf.path)}: ${ruleText(leaf.message, patternsAt(schema, leaf.path), leaf.path)}`,
    ),
  );
}

function schemaErrors(stdout: string): SchemaFailure[] {
  try {
    const parsed = JSON.parse(stdout) as { errors?: unknown };
    if (!Array.isArray(parsed.errors)) return [];
    return parsed.errors.filter((error): error is SchemaFailure => isNode(error));
  } catch {
    return [];
  }
}

function leaves(error: SchemaFailure): Array<{ path: string; message: string }> {
  if (Array.isArray(error.sub_errors) && error.sub_errors.length > 0) {
    return error.sub_errors.flatMap((sub) => leaves(sub));
  }
  const deep = error.best_deep_match;
  return [
    {
      path: typeof deep?.path === "string" ? deep.path : (error.path ?? "$"),
      message: typeof deep?.message === "string" ? deep.message : (error.message ?? ""),
    },
  ];
}

function displayPointer(pointer: string): string {
  if (pointer === "$") return "$";
  return pointer.startsWith("$.") ? pointer.slice(2) : pointer;
}

function pointerTokens(pointer: string): string[] {
  const body = displayPointer(pointer);
  if (body === "$") return [];
  const tokens: string[] = [];
  for (const segment of body.split(".")) {
    for (const match of segment.matchAll(/([^[\]]+)|\[(\d+)\]/g)) tokens.push(match[1] ?? match[2] ?? "");
  }
  return tokens.filter((token) => token !== "");
}

function patternsAt(schema: SchemaNode, pointer: string): string[] {
  return nodesAt(schema, schema, pointerTokens(pointer))
    .map((node) => node.pattern)
    .filter((pattern): pattern is string => typeof pattern === "string");
}

function nodesAt(root: SchemaNode, node: SchemaNode, tokens: readonly string[]): SchemaNode[] {
  const resolved = deref(root, node);
  const found: SchemaNode[] = [];
  for (const branch of combinators(resolved)) found.push(...nodesAt(root, branch, tokens));
  if (tokens.length === 0) return [...found, resolved];
  const [head, ...rest] = tokens;
  if (head === undefined) return found;
  for (const child of childrenFor(resolved, head)) found.push(...nodesAt(root, child, rest));
  return found;
}

function deref(root: SchemaNode, node: SchemaNode): SchemaNode {
  const ref = node.$ref;
  if (typeof ref !== "string" || !ref.startsWith("#/")) return node;
  let current: unknown = root;
  for (const part of ref.slice(2).split("/")) {
    if (!isNode(current)) return node;
    current = current[decodeURIComponent(part)];
  }
  return isNode(current) ? deref(root, current) : node;
}

function combinators(node: SchemaNode): SchemaNode[] {
  const branches: SchemaNode[] = [];
  for (const key of ["oneOf", "anyOf", "allOf"]) {
    const list = node[key];
    if (!Array.isArray(list)) continue;
    for (const item of list) if (isNode(item)) branches.push(item);
  }
  return branches;
}

function childrenFor(node: SchemaNode, token: string): SchemaNode[] {
  const children: SchemaNode[] = [];
  const properties = isNode(node.properties) ? node.properties : undefined;
  if (properties !== undefined && isNode(properties[token])) children.push(properties[token]);
  const patterned = isNode(node.patternProperties) ? node.patternProperties : undefined;
  if (patterned !== undefined) {
    for (const [pattern, child] of Object.entries(patterned)) {
      if (safeTest(pattern, token) && isNode(child)) children.push(child);
    }
  }
  if (isNode(node.additionalProperties)) children.push(node.additionalProperties);
  if (/^\d+$/.test(token) && isNode(node.items)) children.push(node.items);
  return children;
}

function safeTest(pattern: string, token: string): boolean {
  try {
    return new RegExp(pattern).test(token);
  } catch {
    return false;
  }
}

function ruleText(message: string, patterns: readonly string[], pointer = ""): string {
  if (pointer.endsWith("memory.backend") || pointer.endsWith("/memory/backend")) {
    return "sqlite is the only supported value";
  }
  if (message.includes("does not match")) {
    const reference = patterns.some((pattern) => pattern.includes("secret://") || pattern.includes("env:"));
    return reference ? "must match secret:// or env:NAME" : "must match its schema pattern";
  }
  if (message.includes("is not one of")) return "must be one of the allowed values";
  if (message.includes("is not of type") || message.includes("is not valid under any of the given schemas")) {
    return "must match the schema type";
  }
  if (message.includes("Additional properties are not allowed")) return "must not include an unknown key";
  if (message.includes("less than or equal to the minimum")) return "must be greater than its minimum";
  if (message.includes("less than the minimum")) return "must be at least its minimum";
  if (message.includes("is too long") && (pointer.includes("model_ladder") || pointer.includes("model_ladders"))) {
    return "lists more than one model. Use only the pinned model id global.zai.glm-5.3";
  }
  const required = /^'([^']*)' is a required property$/.exec(message);
  if (required?.[1] !== undefined && /^[A-Za-z0-9_.:-]+$/.test(required[1])) return `is missing ${required[1]}`;
  return "does not match its schema";
}

function isNode(value: unknown): value is SchemaNode {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function allowsAnyProperty(root: SchemaNode, node: SchemaNode): boolean {
  const resolved = deref(root, node);
  if (isNode(resolved.additionalProperties) || isNode(resolved.patternProperties)) return true;
  return combinators(resolved).some((branch) => allowsAnyProperty(root, branch));
}

function propertyNames(root: SchemaNode, node: SchemaNode): Set<string> {
  const names = new Set<string>();
  const resolved = deref(root, node);
  if (isNode(resolved.properties)) {
    for (const key of Object.keys(resolved.properties)) names.add(key);
  }
  for (const branch of combinators(resolved)) {
    for (const key of propertyNames(root, branch)) names.add(key);
  }
  return names;
}

function schemaKeyProblems(
  file: string,
  text: string,
  node: ParsedConfig["node"],
  root: SchemaNode,
  schema: SchemaNode,
  parent: string,
): string[] {
  if (node === null || allowsAnyProperty(root, schema)) return [];
  const allowed = propertyNames(root, schema);
  if (allowed.size === 0) return [];
  const problems = unknownKeyErrors(file, text, node, allowed, parent, "must not include an unknown key");
  const resolved = deref(root, schema);
  for (const pair of node.items) {
    const key = pair.key;
    if (key === null || typeof key.value !== "string" || !allowed.has(key.value)) continue;
    const child = asConfigMap(pair.value);
    if (child === null) continue;
    const children = childrenFor(resolved, key.value);
    if (children.length === 0) continue;
    const childParent = parent === "the document" ? key.value : `${parent}.${key.value}`;
    problems.push(...schemaKeyProblems(file, text, child, root, { anyOf: children }, childParent));
  }
  return problems;
}

export function secretProblems(file: string): string[] {
  const parsed = readConfig(file);
  if (parsed.errors.length > 0) return parsed.errors;
  const problems: string[] = [];
  findSecretValues(parsed.value, file, problems);
  return problems;
}

const overlayRule =
  "a team overlay cannot change approval rules, the state machine, or platform checks";
const knownAgents = new Set(["chief_of_staff", "engineer", "tester"]);

export function overlayProblems(file: string): string[] {
  const parsed = readConfig(file);
  if (parsed.errors.length > 0 || parsed.node === null || parsed.text === undefined) return parsed.errors;
  const document = parsed.value;
  if (typeof document !== "object" || document === null || Array.isArray(document)) {
    return [formatConfigError({ file, path: "$", line: 1, column: 1, rule: "must be a mapping" })];
  }
  const problems = unknownKeyErrors(file, parsed.text, parsed.node, overlayKeys, "the document", overlayRule);
  const laddersNode = mapChild(parsed.node, "model_ladders");
  problems.push(...unknownKeyErrors(file, parsed.text, laddersNode, knownAgents, "model_ladders", overlayRule));
  if ("model_ladders" in document && typeof document.model_ladders === "object" && document.model_ladders !== null) {
    for (const agent of knownAgents) {
      if (!(agent in document.model_ladders)) continue;
      const names = ladderNames(document.model_ladders[agent as keyof typeof document.model_ladders]);
      if (names === null || names.join("|") !== defaultLadder.join("|")) {
        const pos = keyPosition(parsed.text, laddersNode, agent);
        problems.push(
          formatConfigError({
            file,
            path: `model_ladders.${agent}`,
            line: pos.line,
            column: pos.column,
            rule: "an overlay may not reorder the ladder. Use only the pinned model id global.zai.glm-5.3",
          }),
        );
      }
    }
  }
  return problems;
}

function ladderNames(ladder: unknown): string[] | null {
  if (!Array.isArray(ladder)) return null;
  const names: string[] = [];
  for (const step of ladder) {
    if (typeof step !== "object" || step === null || !("name" in step) || typeof step.name !== "string") return null;
    names.push(step.name);
  }
  return names;
}

function pairKey(from: string, to: string, when: string): string {
  return `${from}|${to}|${when}`;
}

export function transitionDrift(root: string): string[] {
  const problems: string[] = [];
  const yamlPath = join(root, "config/transitions.yaml");
  const parsed = readConfig(yamlPath);
  if (parsed.errors.length > 0) return parsed.errors.map((problem) => problem.replaceAll(yamlPath, "config/transitions.yaml"));
  const document = parsed.value;
  if (typeof document !== "object" || document === null || !("transitions" in document)) {
    return ["Fix: config/transitions.yaml must list the same 24 moves as platform/agent-runtime/src/state-machine.ts."];
  }
  const retryLimit = "retry_limit" in document ? document.retry_limit : undefined;
  if (retryLimit !== defaultRetryLimit) {
    const pos = keyPosition(parsed.text ?? "", parsed.node, "retry_limit");
    problems.push(
      formatConfigError({
        file: "config/transitions.yaml",
        path: "retry_limit",
        line: pos.line,
        column: pos.column,
        rule: "must match the state machine default",
      }),
    );
  }
  const listed = document.transitions;
  if (!Array.isArray(listed)) {
    return ["Fix: config/transitions.yaml transitions must be a list."];
  }
  const fromYaml = new Set<string>();
  for (const entry of listed) {
    if (typeof entry !== "object" || entry === null) continue;
    const from = "from" in entry ? String(entry.from) : "";
    const to = "to" in entry ? String(entry.to) : "";
    const when = "when" in entry ? String(entry.when) : "";
    fromYaml.add(pairKey(from, to, when));
  }
  const fromCode = new Set(moveRules.map((rule) => pairKey(rule.from, rule.to, rule.when)));
  for (const pair of fromCode) {
    if (!fromYaml.has(pair)) problems.push(`Fix: config/transitions.yaml is missing ${pair.replaceAll("|", " ")}.`);
  }
  for (const pair of fromYaml) {
    if (!fromCode.has(pair)) problems.push(`Fix: config/transitions.yaml has an extra move ${pair.replaceAll("|", " ")}.`);
  }
  if ("states" in document && Array.isArray(document.states)) {
    const yamlStates = document.states.map((state) => String(state));
    if (yamlStates.join(",") !== states.join(",")) {
      problems.push("Fix: config/transitions.yaml states must equal the 11 states in the state machine, in the same order.");
    }
  }

  const basePath = join(root, "config/base.yaml");
  const baseParsed = readConfig(basePath);
  if (baseParsed.errors.length > 0) {
    problems.push(...baseParsed.errors.map((problem) => problem.replaceAll(basePath, "config/base.yaml")));
  }
  const base = baseParsed.value;
  const baseLimit =
    typeof base === "object" && base !== null && "state_machine" in base &&
    typeof base.state_machine === "object" && base.state_machine !== null &&
    "retry_limit" in base.state_machine
      ? base.state_machine.retry_limit
      : undefined;
  if (baseLimit !== defaultRetryLimit) {
    problems.push(
      `Fix: config/base.yaml state_machine.retry_limit must be ${defaultRetryLimit} to match the state machine.`,
    );
  }
  if (typeof baseLimit === "number" && (baseLimit < retryLimitMin || baseLimit > retryLimitMax)) {
    problems.push(`Fix: retry_limit must stay between ${retryLimitMin} and ${retryLimitMax}.`);
  }

  const spec = readFileSync(join(root, "specs/platform/2026-12-16-prototype-design.md"), "utf8");
  const edges = mermaidEdges(spec);
  const mermaidPairs = new Set(edges.map((edge) => `${stateFromMermaidName(edge.from)}->${stateFromMermaidName(edge.to)}`));
  const codePairs = new Set(moveRules.map((rule) => `${rule.from}->${rule.to}`));
  for (const pair of codePairs) {
    if (!mermaidPairs.has(pair)) {
      problems.push(`Fix: the Mermaid block in the platform spec is missing ${pair}.`);
    }
  }
  for (const pair of mermaidPairs) {
    if (!codePairs.has(pair)) {
      problems.push(`Fix: the Mermaid block in the platform spec has an extra move ${pair}.`);
    }
  }
  if (mermaidPairs.size !== 24) {
    problems.push(`Fix: the Mermaid block has ${mermaidPairs.size} moves. The state machine has 24.`);
  }
  if ("states" in document && Array.isArray(document.states)) {
    const edges = listed.flatMap((entry) => {
      if (typeof entry !== "object" || entry === null) return [];
      const from = "from" in entry ? String(entry.from) : "";
      const to = "to" in entry ? String(entry.to) : "";
      const when = "when" in entry ? String(entry.when) : "";
      return [{ from, to, when }];
    });
    for (const edge of unreachableTransitions(document.states.map((state) => String(state)), edges)) {
      problems.push(
        `Fix: ${edge.from} -> ${edge.to} (${edge.when}) is not reachable from ${String(document.states[0])}. Every transition in config/transitions.yaml has to be reachable.`,
      );
    }
  }
  return problems;
}

export function teamFolderProblems(root: string): string[] {
  const problems: string[] = [];
  for (const team of approvedTeams(root)) {
    const teamFile = join(root, "config/teams", team, "team.yaml");
    if (!existsSync(teamFile)) continue;
    const parsed = readConfig(teamFile);
    if (parsed.errors.length > 0) {
      problems.push(...parsed.errors);
      continue;
    }
    const document = parsed.value;
    const name =
      typeof document === "object" && document !== null && "team" in document ? document.team : undefined;
    if (name !== team) {
      problems.push(`Fix: config/teams/${team}/team.yaml must set team: ${team}. The folder name is the team name.`);
    }
    problems.push(...overlayProblems(teamFile));
    problems.push(...targetRepoProblems(teamFile, team));
  }
  problems.push(...teamStackProblems(root));
  return problems;
}

export function targetRepoProblems(file: string, team: string): string[] {
  const parsed = readConfig(file);
  if (parsed.errors.length > 0) return [];
  const document = parsed.value;
  if (typeof document !== "object" || document === null || Array.isArray(document) || !("targetRepos" in document)) {
    return [`Fix: config/teams/${team}/team.yaml must list one or more targetRepos.`];
  }
  const repos = document.targetRepos;
  if (!Array.isArray(repos) || repos.length === 0) {
    return [`Fix: config/teams/${team}/team.yaml must list one or more targetRepos.`];
  }
  const names = new Set<string>();
  const problems: string[] = [];
  for (const entry of repos) {
    if (typeof entry !== "object" || entry === null || !("name" in entry) || typeof entry.name !== "string") continue;
    if (names.has(entry.name)) {
      problems.push(`Fix: config/teams/${team}/team.yaml targetRepos name ${entry.name} is listed twice.`);
    }
    names.add(entry.name);
  }
  return problems;
}

export function configProblems(root: string): string[] {
  const bin = checkJsonschemaBin(root);
  const problems: string[] = [];
  const files: Array<{ schema: string; file: string }> = [
    { schema: "config/schema/base.schema.json", file: "config/base.yaml" },
    { schema: "config/schema/transitions.schema.json", file: "config/transitions.yaml" },
  ];
  for (const team of approvedTeams(root)) {
    files.push(
      { schema: "config/schema/team.schema.json", file: `config/teams/${team}/team.yaml` },
      { schema: "config/schema/routines.schema.json", file: `config/teams/${team}/routines.yaml` },
    );
  }
  const stacks = join(root, "config/stacks");
  if (existsSync(stacks)) {
    for (const name of readdirSync(stacks).sort()) {
      if (!name.endsWith(".yaml")) continue;
      files.push({ schema: "config/schema/stack.schema.json", file: `config/stacks/${name}` });
    }
  }
  for (const entry of files) {
    const file = join(root, entry.file);
    const schema = join(root, entry.schema);
    const result = validateSchema(bin, schema, file);
    if (!result.ok) problems.push(result.message);
    problems.push(...secretProblems(file));
  }
  problems.push(...routineRangeProblems(root));
  problems.push(...transitionDrift(root));
  problems.push(...teamFolderProblems(root));
  problems.push(...passwordProblems(root));
  problems.push(...adapterEnumDrift(root));
  problems.push(...providerRegistryProblems(root));
  return problems;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The schema's adapter enum is the registry list. A hand edit that adds an id fails this check. */
export function adapterEnumProblems(schema: unknown): string[] {
  const defs = isRecord(schema) && isRecord(schema.$defs) ? schema.$defs : undefined;
  const adapter = defs !== undefined && isRecord(defs.adapterId) ? defs.adapterId : undefined;
  const found = adapter?.enum;
  const expected = [...BUILT_IN_ADAPTERS];
  if (!Array.isArray(found) || found.length !== expected.length || found.some((item, index) => item !== expected[index])) {
    return ["Fix: the schema adapter enum must list the adapter registry, in that order."];
  }
  return [];
}

function adapterEnumDrift(root: string): string[] {
  const problems: string[] = [];
  for (const relative of ["config/schema/base.schema.json", "config/schema/team.schema.json"]) {
    const file = join(root, relative);
    if (adapterEnumProblems(readSchema(file)).length > 0) {
      problems.push(`Fix: ${relative} adapter enum must list the adapter registry, in that order.`);
    }
  }
  return problems;
}

/**
 * A ladder provider must be a built-in adapter, a `providers` name, or a module path.
 * The message names the path, not the rejected value.
 */
export function unregisteredProviderProblems(
  document: unknown,
  inherited: readonly string[] = [],
): { readonly problems: string[]; readonly names: string[] } {
  if (!isRecord(document)) return { problems: [], names: [...inherited] };
  const names = [...inherited];
  const problems: string[] = [];
  if (isRecord(document.providers)) {
    for (const [id, entry] of Object.entries(document.providers)) {
      names.push(id);
      if (!isRecord(entry) || typeof entry.adapter !== "string") {
        problems.push(`Fix: providers.${id}.adapter is missing.`);
        continue;
      }
      if (!isBuiltInAdapter(entry.adapter) && !isModulePath(entry.adapter)) {
        problems.push(`Fix: providers.${id}.adapter must be a registered adapter or a module path.`);
      }
      if (
        entry.adapter === "openai-compatible" &&
        (typeof entry.base_url !== "string" || !/^https?:\/\//.test(entry.base_url))
      ) {
        problems.push(`Fix: providers.${id} uses openai-compatible and needs base_url.`);
      }
      if (entry.api_key !== undefined && (typeof entry.api_key !== "string" || !entry.api_key.startsWith("env:"))) {
        problems.push(`Fix: providers.${id}.api_key must be an env:NAME reference.`);
      }
    }
  }
  const agents = isRecord(document.agents) ? document.agents : {};
  for (const role of ["chief_of_staff", "engineer", "tester"]) {
    const agent = agents[role];
    if (!isRecord(agent)) continue;
    problems.push(...rungProviderProblems(agent.model_ladder, `agents.${role}.model_ladder`, names));
    problems.push(...rungProviderProblems(agent.fallback, `agents.${role}.fallback`, names));
  }
  const ladders = isRecord(document.model_ladders) ? document.model_ladders : {};
  for (const role of ["chief_of_staff", "engineer", "tester"]) {
    problems.push(...rungProviderProblems(ladders[role], `model_ladders.${role}`, names));
  }
  return { problems, names };
}

function rungProviderProblems(ladder: unknown, path: string, names: readonly string[]): string[] {
  if (ladder === undefined) return [];
  if (!Array.isArray(ladder)) return [`Fix: ${path} must be a list.`];
  const problems: string[] = [];
  for (let index = 0; index < ladder.length; index += 1) {
    const rung = ladder[index];
    const provider = isRecord(rung) && typeof rung.provider === "string" ? rung.provider : "";
    if (!isRegisteredProvider(provider, names)) {
      problems.push(`Fix: ${path}[${index}].provider is not a registered adapter.`);
      continue;
    }
    if (provider === "openai-compatible" && !names.includes(provider)) {
      problems.push(`Fix: ${path}[${index}].provider needs a providers entry with base_url.`);
    }
  }
  return problems;
}

function providerRegistryProblems(root: string): string[] {
  const base = readConfig(join(root, "config/base.yaml"));
  if (base.errors.length > 0) return [];
  const checked = unregisteredProviderProblems(base.value);
  const problems = [...checked.problems];
  for (const team of approvedTeams(root)) {
    const file = join(root, "config/teams", team, "team.yaml");
    if (!existsSync(file)) continue;
    const parsed = readConfig(file);
    if (parsed.errors.length > 0) continue;
    problems.push(...unregisteredProviderProblems(parsed.value, checked.names).problems);
  }
  return problems;
}

function routineRangeProblems(root: string): string[] {
  const problems: string[] = [];
  for (const dir of [join(root, "config/teams"), join(root, "template/fixtures/demo/config/teams")]) {
    if (!existsSync(dir)) continue;
    for (const team of readdirSync(dir)) {
      const file = join(dir, team, "routines.yaml");
      if (!existsSync(file)) continue;
      try {
        loadTeamRoutines(file);
      } catch (error) {
        problems.push(error instanceof Error ? `${file}: ${error.message}` : `Fix: ${file} has a bad schedule.`);
      }
    }
  }
  return problems;
}

function passwordProblems(root: string): string[] {
  const parsed = readConfig(join(root, "config/base.yaml"));
  if (parsed.errors.length > 0) return parsed.errors;
  const document = parsed.value;
  const passwords =
    typeof document === "object" && document !== null && "secrets" in document &&
    typeof document.secrets === "object" && document.secrets !== null &&
    "team_passwords" in document.secrets &&
    typeof document.secrets.team_passwords === "object" && document.secrets.team_passwords !== null
      ? document.secrets.team_passwords
      : {};
  const problems: string[] = [];
  for (const team of approvedTeams(root)) {
    const expected = `secret://team-${team}-password`;
    const value = team in passwords ? passwords[team as keyof typeof passwords] : undefined;
    if (value !== expected) {
      problems.push(
        `Fix: set secrets.team_passwords.${team} to ${expected} in config/base.yaml. Do not commit the password.`,
      );
    }
  }
  return problems;
}

if (isDirectRun(import.meta.url)) {
  try {
    const requested = process.argv.slice(2).find((arg) => arg !== "--");
    const root = requested !== undefined && requested !== "" ? requested : repoRoot(import.meta.url);
    const problems = configProblems(root);
    if (problems.length === 0) {
      console.log("config: ok");
    } else {
      for (const problem of problems) console.error(problem);
      process.exit(1);
    }
  } catch (error) {
    console.error(renderConfigFailure(error));
    process.exit(1);
  }
}
