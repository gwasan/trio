import { executionAsyncResource } from "node:async_hooks";
import { writeFileSync } from "node:fs";

type RunnerTest = {
  readonly name?: string;
  readonly parent?: RunnerTest | null;
  readonly subtests?: readonly RunnerTest[];
  readonly entryFile?: string;
};

function asTest(value: unknown): RunnerTest | undefined {
  if (value === null || typeof value !== "object") return undefined;
  if (!Array.isArray((value as RunnerTest).subtests)) return undefined;
  return value as RunnerTest;
}

function clean(value: string): string {
  return value.replaceAll("\t", " ").replaceAll("\n", " ").trim();
}

function rootTest(start: RunnerTest): RunnerTest {
  let current = start;
  const seen = new Set<RunnerTest>();
  while (!seen.has(current)) {
    seen.add(current);
    const parent = asTest(current.parent);
    if (parent === undefined) return current;
    current = parent;
  }
  return current;
}

function registeredNames(root: RunnerTest): string[] {
  const names: string[] = [];
  const walk = (node: RunnerTest): void => {
    for (const sub of node.subtests ?? []) {
      if (typeof sub.name === "string" && sub.name !== "" && sub.name !== "<root>") names.push(sub.name);
      walk(sub);
    }
  };
  walk(root);
  return names;
}

/**
 * process.exit drops the child's reporter messages. The names below are the
 * tests the runner had already registered, written before the real exit.
 */
function noteRegisteredTests(): void {
  const path = process.env.TRIO_GATE_TEST_FLIGHT;
  if (path === undefined || path === "") return;
  const current = asTest(executionAsyncResource());
  if (current === undefined) return;
  const root = rootTest(current);
  const file = root.entryFile ?? current.entryFile ?? "";
  if (file === "") return;
  const lines = registeredNames(root)
    .filter((name) => name !== file)
    .map((name) => `registered\t${clean(name)}\t${clean(file)}\n`)
    .join("");
  if (lines === "") return;
  writeFileSync(path, lines, { flag: "a" });
}

const realExit = process.exit;
let leaving = false;
const wrapped = ((code?: number) => {
  if (!leaving) {
    leaving = true;
    try {
      noteRegisteredTests();
    } catch {
      // The process is already leaving. Losing the note still exits.
    }
  }
  realExit(code);
}) as typeof process.exit;
process.exit = wrapped;
