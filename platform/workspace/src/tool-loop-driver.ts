import { classifyGateFailure, failureSignature, premiseReport, repeatedApproach, type GateFailureClass } from "./premise.ts";
import { COST_CAP_MESSAGE, costCapReached, setCostPhase } from "./cost-control.ts";
import { loopHealthTeamDir, recordLoopHealthAttempt } from "./loop-health.ts";
import { spawn } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import type { ConversationMessage, ToolCall, ToolDefinition, ToolResult } from "../../model-provider/src/index.ts";
import type { BuilderDriver, BuilderRunInput, BuilderRunResult } from "./builder-driver.ts";

export const MAX_TOOL_TURNS = 20;
export const MAX_GATE_ATTEMPTS = 3;
export const COMMAND_TIMEOUT_MS = 90_000;
export const OUTPUT_CAP = 32_000;

const SKIP_DIRS = new Set([".git", "node_modules", ".next"]);
const SECRET_ENV = /(SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL|API_KEY|ACCESS_KEY|PRIVATE_KEY|SESSION)/i;

export class SandboxError extends Error {}

function inside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

function nearestExisting(path: string): string {
  let current = path;
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) return current;
    current = parent;
  }
  return current;
}

export function resolveWorktreePath(worktree: string, requested: string | undefined, options: { readonly allowMissing?: boolean } = {}): string {
  const root = realpathSync(worktree);
  const raw = requested === undefined || requested.trim() === "" ? "." : requested.trim();
  if (raw.includes("\0")) throw new SandboxError("Fix: the path contains an invalid character.");
  const parts = raw.split(/[\\/]+/);
  if (parts.some((part) => part === "..")) {
    throw new SandboxError(`Fix: ${raw} uses a parent directory segment. Use a path inside the repository worktree.`);
  }
  const candidate = isAbsolute(raw) ? resolve(raw) : resolve(root, raw);
  if (!inside(root, candidate) && !(isAbsolute(raw) && inside(worktree, candidate))) {
    throw new SandboxError(`Fix: ${raw} is outside the repository worktree.`);
  }
  const existing = nearestExisting(candidate);
  let realExisting: string;
  try {
    realExisting = realpathSync(existing);
  } catch {
    throw new SandboxError(`Fix: ${raw} could not be resolved inside the repository worktree.`);
  }
  if (!inside(root, realExisting)) {
    throw new SandboxError(`Fix: ${raw} resolves through a symbolic link outside the repository worktree.`);
  }
  if (existsSync(candidate)) {
    const real = realpathSync(candidate);
    if (!inside(root, real)) {
      throw new SandboxError(`Fix: ${raw} resolves through a symbolic link outside the repository worktree.`);
    }
    return real;
  }
  if (options.allowMissing !== true) {
    throw new SandboxError(`Fix: ${raw} does not exist in the repository worktree.`);
  }
  return candidate;
}

function displayPath(worktree: string, full: string): string {
  const rel = relative(realpathSync(worktree), full).replaceAll("\\", "/");
  return rel === "" ? "." : rel;
}

function capOutput(text: string, cap = OUTPUT_CAP): string {
  if (text.length <= cap) return text;
  return `${text.slice(0, cap)}\n[output truncated at ${cap} characters]`;
}

function listFiles(worktree: string, input: Record<string, unknown>): string {
  const start = resolveWorktreePath(worktree, typeof input.path === "string" ? input.path : ".");
  const limitRaw = typeof input.max_entries === "number" ? input.max_entries : 500;
  const limit = Math.max(1, Math.min(2000, Math.floor(limitRaw)));
  const found: string[] = [];
  const walk = (dir: string): void => {
    if (found.length >= limit) return;
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (found.length >= limit) return;
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        try {
          resolveWorktreePath(worktree, full);
        } catch {
          continue;
        }
      }
      let info;
      try {
        info = statSync(full);
      } catch {
        continue;
      }
      if (info.isDirectory()) {
        walk(full);
        continue;
      }
      if (info.isFile()) found.push(displayPath(worktree, full));
    }
  };
  if (statSync(start).isDirectory()) walk(start);
  else found.push(displayPath(worktree, start));
  return found.length === 0 ? "(no files)" : found.join("\n");
}

function readFileTool(worktree: string, input: Record<string, unknown>): string {
  if (typeof input.path !== "string" || input.path.trim() === "") throw new SandboxError("Fix: read_file needs a path.");
  const full = resolveWorktreePath(worktree, input.path);
  if (!statSync(full).isFile()) throw new SandboxError(`Fix: ${input.path} is not a file.`);
  const lines = readFileSync(full, "utf8").split("\n");
  const start = typeof input.start_line === "number" && input.start_line >= 1 ? Math.floor(input.start_line) : 1;
  const end = typeof input.end_line === "number" && input.end_line >= start ? Math.floor(input.end_line) : lines.length;
  const slice = lines.slice(start - 1, end);
  return capOutput(slice.map((line, index) => `${start + index}: ${line}`).join("\n"));
}

function searchFiles(worktree: string, input: Record<string, unknown>): string {
  if (typeof input.query !== "string" || input.query === "") throw new SandboxError("Fix: search_files needs a query.");
  const start = resolveWorktreePath(worktree, typeof input.path === "string" ? input.path : ".");
  let matcher: (line: string) => boolean;
  if (input.regex === true) {
    let pattern: RegExp;
    try {
      pattern = new RegExp(input.query);
    } catch {
      throw new SandboxError("Fix: search_files query is not a valid regular expression.");
    }
    matcher = (line) => pattern.test(line);
  } else {
    const needle = input.query;
    matcher = (line) => line.includes(needle);
  }
  const hits: string[] = [];
  const visit = (full: string): void => {
    if (hits.length >= 200) return;
    let info;
    try {
      info = lstatSync(full);
    } catch {
      return;
    }
    if (info.isSymbolicLink()) {
      try {
        const real = resolveWorktreePath(worktree, full);
        info = statSync(real);
        if (info.isDirectory()) return;
        full = real;
      } catch {
        return;
      }
    }
    if (info.isDirectory()) {
      for (const name of readdirSync(full).sort()) {
        if (SKIP_DIRS.has(name)) continue;
        visit(join(full, name));
      }
      return;
    }
    if (!info.isFile() || info.size > 1_000_000) return;
    let text: string;
    try {
      text = readFileSync(full, "utf8");
    } catch {
      return;
    }
    if (text.includes("\0")) return;
    const lines = text.split("\n");
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index] ?? "";
      if (!matcher(line)) continue;
      hits.push(`${displayPath(worktree, full)}:${index + 1}: ${line.slice(0, 400)}`);
      if (hits.length >= 200) return;
    }
  };
  visit(start);
  return hits.length === 0 ? "(no matches)" : capOutput(hits.join("\n"));
}

function writeFileTool(worktree: string, input: Record<string, unknown>): string {
  if (typeof input.path !== "string" || input.path.trim() === "") throw new SandboxError("Fix: write_file needs a path.");
  if (typeof input.content !== "string") throw new SandboxError("Fix: write_file needs string content.");
  const full = resolveWorktreePath(worktree, input.path, { allowMissing: true });
  if (existsSync(full) && statSync(full).isDirectory()) throw new SandboxError(`Fix: ${input.path} is a directory.`);
  mkdirSync(dirname(full), { recursive: true });
  const checked = resolveWorktreePath(worktree, input.path, { allowMissing: true });
  writeFileSync(checked, input.content);
  return `Wrote ${displayPath(worktree, checked)} (${input.content.length} characters).`;
}

function editFileTool(worktree: string, input: Record<string, unknown>): string {
  if (typeof input.path !== "string" || input.path.trim() === "") throw new SandboxError("Fix: edit_file needs a path.");
  if (typeof input.old_text !== "string" || input.old_text === "") throw new SandboxError("Fix: edit_file needs non-empty old_text.");
  if (typeof input.new_text !== "string") throw new SandboxError("Fix: edit_file needs string new_text.");
  const full = resolveWorktreePath(worktree, input.path);
  const text = readFileSync(full, "utf8");
  const first = text.indexOf(input.old_text);
  if (first === -1) throw new SandboxError(`Fix: old_text was not found in ${input.path}.`);
  if (text.indexOf(input.old_text, first + input.old_text.length) !== -1) {
    throw new SandboxError(`Fix: old_text occurs more than once in ${input.path}. Include more surrounding text so it is unique.`);
  }
  writeFileSync(full, text.slice(0, first) + input.new_text + text.slice(first + input.old_text.length));
  return `Edited ${displayPath(worktree, full)}.`;
}

function commandEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || SECRET_ENV.test(key)) continue;
    env[key] = value;
  }
  delete env.PORT;
  env.CI = env.CI ?? "1";
  return env;
}

export function runSandboxedCommand(
  worktree: string,
  command: string,
  timeoutMs = COMMAND_TIMEOUT_MS,
  outputCap = OUTPUT_CAP,
): Promise<{ readonly ok: boolean; readonly output: string }> {
  const cwd = realpathSync(worktree);
  const bounded = Math.max(1, Math.min(COMMAND_TIMEOUT_MS, Math.floor(timeoutMs)));
  return new Promise((resolvePromise) => {
    const child = spawn("bash", ["-lc", command], {
      cwd,
      env: commandEnv(),
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    let truncated = false;
    const append = (chunk: Buffer | string): void => {
      if (truncated) return;
      output += String(chunk);
      if (output.length > outputCap) {
        output = output.slice(0, outputCap);
        truncated = true;
      }
    };
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid !== undefined && process.platform !== "win32") {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
      } else {
        child.kill("SIGKILL");
      }
    }, bounded);
    child.on("error", (error) => {
      clearTimeout(timer);
      resolvePromise({ ok: false, output: `Fix: the command could not start. ${error.message}` });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const body = truncated ? `${output}\n[output truncated at ${outputCap} characters]` : output;
      if (timedOut) {
        resolvePromise({ ok: false, output: `${body}\nFix: the command was killed after ${Math.round(bounded / 1000)} seconds.`.trim() });
        return;
      }
      resolvePromise({ ok: code === 0, output: `${body}\nexit ${code ?? "missing"}`.trim() });
    });
  });
}

export const TOOL_DEFINITIONS: readonly ToolDefinition[] = [
  {
    name: "list_files",
    description: "List files in the repository worktree. Skips .git, node_modules, and .next.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Directory or file inside the worktree. Defaults to the worktree root." },
        max_entries: { type: "integer", description: "Maximum number of files to return." },
      },
    },
  },
  {
    name: "read_file",
    description: "Read a text file in the repository worktree, optionally limited to a line range.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        start_line: { type: "integer" },
        end_line: { type: "integer" },
      },
      required: ["path"],
    },
  },
  {
    name: "search_files",
    description: "Search text or a regular expression across files in the repository worktree.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string" },
        path: { type: "string" },
        regex: { type: "boolean" },
      },
      required: ["query"],
    },
  },
  {
    name: "write_file",
    description: "Create or overwrite a file inside the repository worktree.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        content: { type: "string" },
      },
      required: ["path", "content"],
    },
  },
  {
    name: "edit_file",
    description: "Replace one exact, unique occurrence of old_text with new_text in a worktree file.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        old_text: { type: "string" },
        new_text: { type: "string" },
      },
      required: ["path", "old_text", "new_text"],
    },
  },
  {
    name: "run_command",
    description: "Run a shell command inside the repository worktree with a bounded timeout of at most 90 seconds.",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string" },
        timeout_ms: { type: "integer" },
      },
      required: ["command"],
    },
  },
];

export async function executeTool(worktree: string, call: ToolCall): Promise<ToolResult> {
  try {
    let content: string;
    switch (call.name) {
      case "list_files":
        content = listFiles(worktree, call.input);
        break;
      case "read_file":
        content = readFileTool(worktree, call.input);
        break;
      case "search_files":
        content = searchFiles(worktree, call.input);
        break;
      case "write_file":
        content = writeFileTool(worktree, call.input);
        break;
      case "edit_file":
        content = editFileTool(worktree, call.input);
        break;
      case "run_command": {
        if (typeof call.input.command !== "string" || call.input.command.trim() === "") {
          throw new SandboxError("Fix: run_command needs a command.");
        }
        const timeout = typeof call.input.timeout_ms === "number" ? call.input.timeout_ms : COMMAND_TIMEOUT_MS;
        const result = await runSandboxedCommand(worktree, call.input.command, timeout);
        content = result.output;
        return { toolCallId: call.id, content: capOutput(content), ...(result.ok ? {} : { isError: true }) };
      }
      default:
        if (!/^[a-zA-Z0-9_-]+$/.test(call.name)) {
          throw new SandboxError(
            `Fix: invalid tool name ${JSON.stringify(call.name)}. Tool names must match [a-zA-Z0-9_-]+.`,
          );
        }
        throw new SandboxError(`Fix: unknown tool ${call.name}.`);
    }
    return { toolCallId: call.id, content };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Fix: the tool failed.";
    return { toolCallId: call.id, content: message, isError: true };
  }
}

export const toolLoopDriver: BuilderDriver = {
  id: "tool-loop",
  async run(input: BuilderRunInput): Promise<BuilderRunResult> {
    const maxToolTurns = input.maxToolTurns ?? MAX_TOOL_TURNS;
    const maxGateAttempts = input.maxGateAttempts ?? MAX_GATE_ATTEMPTS;
    const messages: ConversationMessage[] = [{ role: "user", text: input.brief }];
    const notes: string[] = ["Builder driver: tool-loop"];
    let lastFailure = "Fix: the builder did not run.";
    let toolTurns = 0;
    let previousClass: { failureClass: GateFailureClass; signature: string } | undefined;
    let feedbackCount = 0;
    for (let attempt = 1; attempt <= maxGateAttempts; attempt += 1) {
      if (attempt > 1 && costCapReached()) {
        const cappedDir = loopHealthTeamDir(input.worktree, process.env.TRIO_TEAM_DIR);
        if (cappedDir !== undefined) recordLoopHealthAttempt({ teamDir: cappedDir, attempt, gateOk: false, aborted: true, output: COST_CAP_MESSAGE });
        return { ok: false, attempts: attempt - 1, notes, lastFailure: COST_CAP_MESSAGE + "\n" + lastFailure, toolTurns };
      }
      setCostPhase("builder", input.worktree);
      let capped = false;
      for (let turn = 1; turn <= maxToolTurns; turn += 1) {
        if (costCapReached()) {
          capped = true;
          break;
        }
        const response = await input.converse({
          system: input.system,
          messages,
          tools: TOOL_DEFINITIONS,
          maxTokens: 8192,
          timeoutMs: 120_000,
        });
        toolTurns += 1;
        messages.push({
          role: "assistant",
          ...(response.text === "" ? {} : { text: response.text }),
          ...(response.toolCalls.length === 0 ? {} : { toolCalls: response.toolCalls }),
        });
        if (response.toolCalls.length === 0) break;
        const results: ToolResult[] = [];
        for (const call of response.toolCalls) results.push(await executeTool(input.worktree, call));
        messages.push({ role: "user", toolResults: results });
      }
      setCostPhase("evaluating", input.worktree);
      const gate = await input.evaluateGates(attempt);
      const healthDir = loopHealthTeamDir(input.worktree, process.env.TRIO_TEAM_DIR);
      if (healthDir !== undefined) recordLoopHealthAttempt({ teamDir: healthDir, attempt, gateOk: gate.ok, aborted: capped || costCapReached(), output: capped || costCapReached() ? COST_CAP_MESSAGE + "\n" + gate.output : gate.output });
      if (gate.ok) {
        notes.push(`Attempt ${attempt}/${maxGateAttempts} succeeded.`);
        return { ok: true, attempts: attempt, notes, lastFailure: "", toolTurns };
      }
      lastFailure = gate.output;
      if (gate.feedback === true) {
        notes.push("Delivery refused before the gate: " + gate.output);
        feedbackCount += 1;
        if (gate.stop === true || feedbackCount > 3) return { ok: false, attempts: attempt, notes, lastFailure, toolTurns };
        messages.push({ role: "user", text: gate.output });
        attempt -= 1;
        continue;
      }
      notes.push(`Attempt ${attempt}/${maxGateAttempts} failed: ${gate.output.slice(0, 2500)}`);
      if (gate.stop === true) {
        return { ok: false, attempts: attempt, notes, lastFailure, toolTurns };
      }
      const failureClass = classifyGateFailure(gate.output);
        const current = { failureClass, signature: failureSignature(gate.output) };
      if (repeatedApproach(previousClass, current)) {
        const report = premiseReport(failureClass, gate.output);
        notes.push(report);
        return { ok: false, attempts: attempt, notes, lastFailure: report + "\n" + lastFailure, toolTurns };
      }
      previousClass = current;
      if (attempt < maxGateAttempts) {
        messages.push({
          role: "user",
          text: `The deterministic gates failed. Read the raw failure output, inspect the relevant files with the tools, and fix the cause.\n\n${gate.output}`,
        });
      }
    }
    return { ok: false, attempts: maxGateAttempts, notes, lastFailure, toolTurns };
  },
};

export function selectBuilderDriver(name: string): BuilderDriver {
  if (name === "tool-loop") return toolLoopDriver;
  throw new Error(`Fix: unknown builder driver ${name}.`);
}
