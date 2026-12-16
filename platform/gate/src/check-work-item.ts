/**
 * config/transitions.yaml is the work-item list. This check generates the
 * statechart from it and diffs that list against the TLA+ Next actions.
 * A mismatch prints a diff and fails. TLC is a separate step (--tlc).
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { dirname, join } from "node:path";

import { parse } from "yaml";

import { isDirectRun } from "./is-main.ts";
import { repoRoot } from "./repo-root.ts";

const YAML_PATH = "config/transitions.yaml";
const SPEC_PATH = "specs/platform/2026-12-16-prototype-design.md";
const README_PATH = "README.md";
const TLA_PATH = "specs/platform/model/WorkItem.tla";
const CFG_PATH = "specs/platform/model/WorkItem.cfg";

const TLA_VERSION = "1.8.0";
const TLA_URL = `https://github.com/tlaplus/tlaplus/releases/download/v${TLA_VERSION}/tla2tools.jar`;
/** GitHub release asset digest for tlaplus v1.8.0, confirmed 16 December 2026. */
const TLA_SHA256 = "b6cd3c359d6b9f5ee8af6699fb8e0e87606cbbff644954fbe79fd8f4b68da6f7";

type Move = { readonly from: string; readonly to: string; readonly when: string };

type Listed = {
  readonly retry: number;
  readonly init: string;
  readonly states: readonly string[];
  readonly stutter: readonly string[];
  readonly transitions: readonly Move[];
};

function fail(message: string): never {
  throw new Error(message.startsWith("Fix:") ? message : `Fix: ${message}`);
}

function pascalState(name: string): string {
  return name
    .split("-")
    .map((part) => (part.length === 0 ? "" : part.charAt(0).toUpperCase() + part.slice(1)))
    .join("");
}

function readYamlText(text: string): { readonly retry: number; readonly states: readonly string[]; readonly transitions: readonly Move[] } {
  const document = parse(text) as unknown;
  if (typeof document !== "object" || document === null) {
    fail("config/transitions.yaml must be a mapping.");
  }
  const retry = "retry_limit" in document ? document.retry_limit : undefined;
  const states = "states" in document ? document.states : undefined;
  const transitions = "transitions" in document ? document.transitions : undefined;
  if (typeof retry !== "number" || !Number.isInteger(retry) || !Array.isArray(states) || !Array.isArray(transitions)) {
    fail("config/transitions.yaml needs an integer retry_limit, a states list, and a transitions list.");
  }
  const names = states.map((state) => {
    if (typeof state !== "string" || state === "") fail("each state in config/transitions.yaml must be a non-empty string.");
    return state;
  });
  const start = names[0];
  if (start === undefined) fail("config/transitions.yaml needs a start state. The first state is where a work item begins.");
  const moves: Move[] = [];
  for (const entry of transitions) {
    if (typeof entry !== "object" || entry === null) fail("each transition in config/transitions.yaml must be a mapping.");
    const from = "from" in entry ? entry.from : undefined;
    const to = "to" in entry ? entry.to : undefined;
    const when = "when" in entry ? entry.when : undefined;
    if (typeof from !== "string" || typeof to !== "string" || typeof when !== "string") {
      fail("each transition in config/transitions.yaml needs from, to, and when strings.");
    }
    if (!names.includes(from) || !names.includes(to)) {
      fail(`transition ${from} -> ${to} uses a state that is not in the states list.`);
    }
    moves.push({ from, to, when });
  }
  return { retry, states: names, transitions: moves };
}

function terminals(states: readonly string[], transitions: readonly { readonly from: string }[]): readonly string[] {
  const outgoing = new Set(transitions.map((move) => move.from));
  return states.filter((state) => !outgoing.has(state));
}

export function mermaidDiagram(yamlText: string): string {
  const model = readYamlText(yamlText);
  const start = model.states[0];
  if (start === undefined) fail("config/transitions.yaml needs a start state.");
  const lines = ["stateDiagram-v2", `    [*] --> ${pascalState(start)}`];
  for (const move of model.transitions) {
    lines.push(`    ${pascalState(move.from)} --> ${pascalState(move.to)}: ${move.when}`);
  }
  for (const state of terminals(model.states, model.transitions)) {
    lines.push(`    ${pascalState(state)} --> [*]`);
  }
  return `${lines.join("\n")}\n`;
}

function stripComments(text: string): string {
  const withoutBlocks = text.replace(/\(\*[\s\S]*?\*\)/g, "");
  return withoutBlocks
    .split("\n")
    .map((line) => {
      const mark = line.indexOf("\\*");
      return mark === -1 ? line : line.slice(0, mark);
    })
    .join("\n");
}

function quoted(body: string | undefined): string[] {
  if (body === undefined) return [];
  const names: string[] = [];
  for (const match of body.matchAll(/"([^"]*)"/g)) {
    const name = match[1];
    if (name === undefined || name === "") fail("a TLA+ state string is empty.");
    names.push(name);
  }
  return names;
}

type Definition = { readonly name: string; readonly body: string };

function definitions(text: string): readonly Definition[] {
  const source = stripComments(text);
  const marks: { name: string; bodyStart: number; matchStart: number }[] = [];
  for (const match of source.matchAll(/^([A-Za-z][A-Za-z0-9]*)\s*==\s*/gm)) {
    const name = match[1];
    if (name === undefined || match.index === undefined) continue;
    marks.push({ name, bodyStart: match.index + match[0].length, matchStart: match.index });
  }
  return marks.map((mark, index) => {
    const next = marks[index + 1];
    const end = next === undefined ? source.length : next.matchStart;
    return { name: mark.name, body: source.slice(mark.bodyStart, end) };
  });
}

function lookup(defs: readonly Definition[], name: string): string {
  const found = defs.find((definition) => definition.name === name);
  if (found === undefined) fail(`WorkItem.tla Next names ${name}, and that action is not defined.`);
  return found.body;
}

function parseAction(name: string, body: string): { readonly transitions: Move[]; readonly stutter: readonly string[] } {
  const primed = body.replaceAll("st'", "ST_PRIME");
  const post = quotedAssignments(primed, "ST_PRIME");
  const postIn = [...primed.matchAll(/ST_PRIME\s*\\in\s*\{([^}]*)\}/g)];
  const pre = quotedAssignments(primed, "st");
  const preIn = [...primed.matchAll(/(?<![A-Za-z0-9_])st\s*\\in\s*\{([^}]*)\}/g)];
  if (postIn.length > 0 || post.length > 1) {
    fail(`WorkItem.tla action ${name} must set the next state with one st' = "state".`);
  }
  if ((pre.length > 0 && preIn.length > 0) || pre.length > 1 || preIn.length > 1) {
    fail(`WorkItem.tla action ${name} must constrain st once, with = or \\in.`);
  }
  const from = pre.length > 0 ? pre : quoted(preIn[0]?.[1]);
  if (from.length === 0) fail(`WorkItem.tla action ${name} does not say which state it starts from.`);
  const next = post[0];
  if (next === undefined) {
    if (!primed.includes("UNCHANGED")) {
      fail(`WorkItem.tla action ${name} does not set st' and is not an UNCHANGED stutter.`);
    }
    return { transitions: [], stutter: from };
  }
  return {
    transitions: from.map((state) => ({ from: state, to: next, when: "" })),
    stutter: [],
  };
}

function quotedAssignments(body: string, token: string): string[] {
  const pattern =
    token === "st"
      ? /(?<![A-Za-z0-9_])st\s*=\s*"([^"]+)"/g
      : /ST_PRIME\s*=\s*"([^"]+)"/g;
  const names: string[] = [];
  for (const match of body.matchAll(pattern)) {
    const name = match[1];
    if (name !== undefined) names.push(name);
  }
  return names;
}

function retryFromCfg(cfg: string): number {
  if (/CHECK_DEADLOCK\s+FALSE/i.test(cfg)) {
    fail(
      "WorkItem.cfg must not set CHECK_DEADLOCK FALSE. A deadlock is a failure unless WorkItem.tla declares that state with \\* INTENDED_DEADLOCK.",
    );
  }
  const match = /MaxRetries\s*=\s*(\d+)/.exec(cfg);
  const raw = match?.[1];
  if (raw === undefined) fail("WorkItem.cfg must set MaxRetries to an integer.");
  return Number(raw);
}

function parseTla(tla: string, cfg: string): Listed {
  const defs = definitions(tla);
  const states = quoted(lookup(defs, "States"));
  if (states.length === 0) fail("WorkItem.tla States must list the state names.");
  const initBody = lookup(defs, "Init");
  const init = quotedAssignments(initBody.replaceAll("st'", "ST_PRIME"), "st");
  if (init.length !== 1 || init[0] === undefined) fail('WorkItem.tla Init must set st once, with st = "state".');
  const nextBody = lookup(defs, "Next");
  const names = nextBody.match(/[A-Za-z][A-Za-z0-9]*/g) ?? [];
  if (names.length === 0) fail("WorkItem.tla Next must name its actions.");
  const transitions: Move[] = [];
  const stutter: string[] = [];
  for (const name of names) {
    const action = parseAction(name, lookup(defs, name));
    transitions.push(...action.transitions);
    stutter.push(...action.stutter);
  }
  const known = new Set(states);
  if (!known.has(init[0])) fail(`WorkItem.tla Init state ${init[0]} is not in States.`);
  for (const move of transitions) {
    if (!known.has(move.from) || !known.has(move.to)) {
      fail(`WorkItem.tla Next uses ${move.from} -> ${move.to}, and one of those states is not in States.`);
    }
  }
  for (const state of stutter) {
    if (!known.has(state)) fail(`WorkItem.tla stutters in ${state}, which is not in States.`);
  }
  return { retry: retryFromCfg(cfg), init: init[0], states, stutter, transitions };
}

function fromYaml(text: string): Listed {
  const model = readYamlText(text);
  const start = model.states[0];
  if (start === undefined) fail("config/transitions.yaml needs a start state.");
  return {
    retry: model.retry,
    init: start,
    states: model.states,
    stutter: terminals(model.states, model.transitions),
    transitions: model.transitions,
  };
}

function canonical(model: Listed): string {
  const lines = [
    `retry ${model.retry}`,
    `init ${model.init}`,
    ...[...model.states].sort().map((state) => `state ${state}`),
    ...[...new Set(model.stutter)].sort().map((state) => `stutter ${state}`),
    ...model.transitions.map((move) => `transition ${move.from} -> ${move.to}`).sort(),
  ];
  return `${lines.join("\n")}\n`;
}

function unifiedDiff(leftLabel: string, left: string, rightLabel: string, right: string): string {
  if (left === right) return "";
  const dir = mkdtempSync(join(tmpdir(), "trio-diff-"));
  try {
    const leftPath = join(dir, "left");
    const rightPath = join(dir, "right");
    writeFileSync(leftPath, left);
    writeFileSync(rightPath, right);
    const result = spawnSync("diff", ["-u", "--label", leftLabel, "--label", rightLabel, leftPath, rightPath], {
      encoding: "utf8",
    });
    if (result.status === 0) return "";
    if (result.status === 1) return result.stdout;
    fail(`diff failed while comparing ${leftLabel} and ${rightLabel}. ${result.stderr}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function diffModels(yamlText: string, tlaText: string, cfgText: string): string {
  const diff = unifiedDiff(
    YAML_PATH,
    canonical(fromYaml(yamlText)),
    `${TLA_PATH} + ${CFG_PATH}`,
    canonical(parseTla(tlaText, cfgText)),
  );
  return diff ?? "";
}

function mermaidFence(text: string, file: string): string {
  const fences = [...text.matchAll(/```mermaid\r?\n([\s\S]*?)```/g)];
  if (fences.length !== 1) {
    fail(`${file} must contain one mermaid statechart generated from config/transitions.yaml. Found ${fences.length}.`);
  }
  return fences[0]?.[1] ?? "";
}

function readRequired(root: string, relative: string): string {
  const path = join(root, relative);
  if (!existsSync(path)) fail(`${relative} is missing.`);
  return readFileSync(path, "utf8");
}

export function workItemDrift(root: string): string {
  try {
    const yamlText = readRequired(root, YAML_PATH);
    const diagram = mermaidDiagram(yamlText);
    const parts = [
      diffModels(yamlText, readRequired(root, TLA_PATH), readRequired(root, CFG_PATH)),
      unifiedDiff("generated from config/transitions.yaml", diagram, SPEC_PATH, mermaidFence(readRequired(root, SPEC_PATH), SPEC_PATH)),
      unifiedDiff("generated from config/transitions.yaml", diagram, README_PATH, mermaidFence(readRequired(root, README_PATH), README_PATH)),
    ];
    return parts.filter((part) => part !== "").join("\n");
  } catch (error) {
    const message = error instanceof Error ? error.message : "the work-item check failed";
    return message.startsWith("Fix:") ? message : `Fix: ${message}`;
  }
}

function writeDiagram(root: string): void {
  const diagram = mermaidDiagram(readRequired(root, YAML_PATH));
  for (const relative of [SPEC_PATH, README_PATH]) {
    const path = join(root, relative);
    const text = readRequired(root, relative);
    if ([...text.matchAll(/```mermaid/g)].length !== 1) {
      fail(`${relative} must already contain one mermaid fence. The generator replaces that fence and does not insert a new one.`);
    }
    writeFileSync(path, text.replace(/```mermaid\r?\n[\s\S]*?```/, `\`\`\`mermaid\n${diagram}\`\`\``));
  }
}

export function intendedDeadlocks(tla: string): readonly string[] {
  const names: string[] = [];
  for (const line of tla.split(/\r?\n/)) {
    const match = /^\s*\\\*\s*INTENDED_DEADLOCK\s+(\S+)\s*$/.exec(line);
    const name = match?.[1];
    if (name === undefined || name === "none") continue;
    names.push(name);
  }
  return names;
}

export function tlcCommand(jar: string, work: string): { readonly command: string; readonly args: readonly string[] } {
  return {
    command: "timeout",
    args: [
      "-k",
      "10",
      "120",
      "nice",
      "java",
      "-XX:+UseParallelGC",
      `-Djava.io.tmpdir=${join(work, "io")}`,
      "-cp",
      jar,
      "tlc2.TLC",
      "-workers",
      "1",
      "-cleanup",
      "-metadir",
      join(work, "meta"),
      "-config",
      "WorkItem.cfg",
      "WorkItem.tla",
    ],
  };
}

export function tlcVerdict(output: string, status: number | null, intended: readonly string[]): string | undefined {
  if (status === 124 || status === 137 || status === null) {
    return "Fix: TLC exceeded 120 seconds. The run is capped with timeout -k 10 120.";
  }
  if (/Parsing or semantic analysis failed/.test(output) || /Fatal errors while parsing/.test(output)) {
    return "Fix: TLC could not parse specs/platform/model/WorkItem.tla.";
  }
  if (/is violated/.test(output)) {
    return "Fix: TLC found an invariant violation in the work-item model.";
  }
  if (/Error: Deadlock reached\./.test(output)) {
    const stuck = [...output.matchAll(/\/\\ st = "([^"]+)"/g)]
      .map((match) => match[1])
      .filter((name): name is string => name !== undefined)
      .at(-1);
    const state = stuck ?? "unknown";
    if (intended.includes(state)) return undefined;
    return `Fix: TLC reached a deadlock in ${state}. It is not declared with \\* INTENDED_DEADLOCK ${state} in WorkItem.tla. Terminal states stutter in End, so a deadlock is a state the model did not intend to stop in.`;
  }
  if (status !== 0) return `Fix: TLC exited ${status}.`;
  if (!output.includes("No error has been found.")) return "Fix: TLC did not report a clean run.";
  const count = /(\d+) distinct states found/.exec(output);
  if (count?.[1] === undefined || Number(count[1]) < 1) return "Fix: TLC did not find any distinct states.";
  return undefined;
}

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function tlaJar(): string {
  const cache = join(homedir(), ".cache", "trio", `tla2tools-${TLA_VERSION}.jar`);
  if (existsSync(cache) && sha256File(cache) === TLA_SHA256) return cache;
  if (existsSync(cache)) rmSync(cache);
  const dir = mkdtempSync(join(tmpdir(), "trio-tla-download-"));
  try {
    const partial = join(dir, "tla2tools.jar");
    const result = spawnSync("curl", ["-fsSL", "--retry", "3", "--retry-delay", "2", "-o", partial, TLA_URL], {
      encoding: "utf8",
    });
    if (result.status !== 0) fail(`could not download ${TLA_URL}. ${result.stderr}`);
    const hash = sha256File(partial);
    if (hash !== TLA_SHA256) {
      fail(`tla2tools.jar ${TLA_VERSION} checksum mismatch. Expected ${TLA_SHA256}, got ${hash}. Refusing to run TLC.`);
    }
    mkdirSync(dirname(cache), { recursive: true });
    copyFileSync(partial, cache);
    return cache;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function runTlc(root: string): { readonly output: string; readonly problem: string | undefined } {
  const model = join(root, "specs/platform/model");
  const jar = tlaJar();
  const work = mkdtempSync(join(tmpdir(), "trio-tlc-"));
  try {
    mkdirSync(join(work, "io"));
    mkdirSync(join(work, "meta"));
    copyFileSync(join(model, "WorkItem.tla"), join(work, "WorkItem.tla"));
    copyFileSync(join(model, "WorkItem.cfg"), join(work, "WorkItem.cfg"));
    const command = tlcCommand(jar, work);
    const result = spawnSync(command.command, [...command.args], {
      cwd: work,
      encoding: "utf8",
      timeout: 140_000,
    });
    const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
    const status = result.error !== undefined && result.status === null ? null : result.status;
    const intended = intendedDeadlocks(readFileSync(join(work, "WorkItem.tla"), "utf8"));
    return { output, problem: tlcVerdict(output, status, intended) };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (isDirectRun(import.meta.url)) {
  const root = repoRoot(import.meta.url);
  try {
    if (process.argv.includes("--write")) writeDiagram(root);
    const drift = workItemDrift(root);
    if (drift !== "") {
      console.error(drift);
      process.exit(1);
    }
    if (!process.argv.includes("--tlc")) {
      console.log("work-item: ok");
      process.exit(0);
    }
    const result = runTlc(root);
    process.stdout.write(result.output.endsWith("\n") ? result.output : `${result.output}\n`);
    if (result.problem !== undefined) {
      console.error(result.problem);
      process.exit(1);
    }
    console.log("tlc: ok");
  } catch (error) {
    const message = error instanceof Error ? error.message : "work-item check failed";
    console.error(message.startsWith("Fix:") ? message : `Fix: ${message}`);
    process.exit(1);
  }
}
