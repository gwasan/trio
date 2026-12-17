import { executionAsyncResource } from "node:async_hooks";
import { writeFileSync } from "node:fs";

type RunnerTest = {
  readonly name?: string;
  readonly parent?: RunnerTest | null;
  readonly parentTest?: RunnerTest | null;
  readonly subtests?: readonly RunnerTest[];
  readonly entryFile?: string;
  readonly finished?: boolean;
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

function unfinishedNames(root: RunnerTest): string[] {
  const names: string[] = [];
  const walk = (node: RunnerTest): void => {
    for (const sub of node.subtests ?? []) {
      if (typeof sub.name === "string" && sub.name !== "" && sub.name !== "<root>" && sub.finished !== true) {
        names.push(sub.name);
      }
      walk(sub);
    }
  };
  walk(root);
  return names;
}

function fileFromArgv(): string {
  // A test child is re-execed as `node <file>`. The runner parent has a longer argv.
  const args = process.argv.slice(1).filter((arg) => !arg.startsWith("-"));
  if (args.length !== 1) return "";
  return args[0] ?? "";
}

/**
 * A hook's tests hang off parentTest. A test's tests hang off parent.
 * Top-level code is neither, and the file path is the child argv.
 */
function exitContext(current: unknown): { readonly root: RunnerTest | undefined; readonly file: string } {
  const node = asTest(current);
  const parentTest = asTest(node?.parentTest);
  const root = parentTest !== undefined ? rootTest(parentTest) : node === undefined ? undefined : rootTest(node);
  const file = root?.entryFile || fileFromArgv();
  return { root, file };
}

/**
 * process.exit and process.reallyExit both reach reallyExit, and both drop
 * the child's reporter messages. The file line is written even when this
 * call is not inside a test. A normal file never calls reallyExit.
 */
function noteExit(): void {
  const path = process.env.TRIO_GATE_TEST_FLIGHT;
  if (path === undefined || path === "") return;
  const { root, file } = exitContext(executionAsyncResource());
  if (file === "") return;
  const names =
    root === undefined ? [] : unfinishedNames(root).filter((name) => name !== file);
  const lines = [
    `exited\t${clean(file)}\t${clean(file)}\n`,
    ...names.map((name) => `registered\t${clean(name)}\t${clean(file)}\n`),
  ].join("");
  writeFileSync(path, lines, { flag: "a" });
}

type ReallyExit = (code?: number) => never;
const proc = process as NodeJS.Process & { reallyExit: ReallyExit };
const realReallyExit = proc.reallyExit.bind(process);
let leaving = false;
proc.reallyExit = ((code?: number) => {
  if (!leaving) {
    leaving = true;
    try {
      noteExit();
    } catch {
      // The process is already leaving. Losing the note still exits.
    }
  }
  realReallyExit(code);
}) as ReallyExit;
