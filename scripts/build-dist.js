import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import ts from "typescript";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const roots = [
  "packages/cli/src",
  "platform/gate/src",
  "platform/portal/src",
  "platform/graphical-answers/src",
  "platform/agent-runtime/src",
  "platform/team-store/src",
  "platform/model-provider/src",
  "platform/workspace/src",
  "migrations",
];

// The packed CLI loads these compiled files from dist/. Spike sources stay out of the tarball.
const extraFiles = [
  "spikes/runtime/src/banned-identifiers.ts",
  "spikes/runtime/src/config-error.ts",
  "spikes/runtime/src/scheduler.ts",
  "spikes/runtime/src/check-timers.ts",
  "spikes/runtime/src/check-timers-cli.ts",
];
// The schema worker spawns this script beside the compiled thread.
const copiedFiles = ["platform/gate/src/spec-schema-worker.py", "template/app/deploy/bedrock.mjs"];
// The packed portal loads this beside the compiled module. Fixtures and eval are not read on that path.
const copiedTrees = ["platform/graphical-answers/catalog"];

function filesIn(dir, found) {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "tests" || name === "fixtures") continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      filesIn(path, found);
      continue;
    }
    if (name.endsWith(".ts") && !name.endsWith(".d.ts") && !name.endsWith(".test.ts")) found.push(path);
  }
}

function rewriteSpecifiers(context) {
  const visit = (node) => {
    const specifier = node.moduleSpecifier;
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      specifier !== undefined &&
      ts.isStringLiteral(specifier) &&
      specifier.text.startsWith(".") &&
      specifier.text.endsWith(".ts")
    ) {
      const next = ts.factory.createStringLiteral(`${specifier.text.slice(0, -3)}.js`);
      if (ts.isImportDeclaration(node)) {
        return ts.factory.updateImportDeclaration(node, node.modifiers, node.importClause, next, node.attributes);
      }
      return ts.factory.updateExportDeclaration(
        node,
        node.modifiers,
        node.isTypeOnly,
        node.exportClause,
        next,
        node.attributes,
      );
    }
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length === 1 &&
      node.arguments[0] !== undefined &&
      ts.isStringLiteral(node.arguments[0]) &&
      node.arguments[0].text.startsWith(".") &&
      node.arguments[0].text.endsWith(".ts")
    ) {
      const spec = node.arguments[0].text;
      return ts.factory.updateCallExpression(node, node.expression, node.typeArguments, [
        ts.factory.createStringLiteral(`${spec.slice(0, -3)}.js`),
      ]);
    }
    return ts.visitEachChild(node, visit, context);
  };
  return (sourceFile) => ts.visitNode(sourceFile, visit);
}

function compile(file) {
  const source = readFileSync(file, "utf8");
  const result = ts.transpileModule(source, {
    fileName: file,
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      verbatimModuleSyntax: true,
      isolatedModules: true,
    },
    transformers: { before: [rewriteSpecifiers] },
  });
  const diagnostics = result.diagnostics ?? [];
  if (diagnostics.length > 0) {
    for (const diagnostic of diagnostics) {
      console.error(ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));
    }
    throw new Error(`Fix: ${relative(repo, file)} did not compile.`);
  }
  return result.outputText;
}

function filesUnder(dir, found = [], base = dir) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) filesUnder(path, found, base);
    else found.push(relative(base, path));
  }
  return found;
}

function withLock(outDir, body) {
  mkdirSync(dirname(outDir), { recursive: true });
  const lock = `${outDir}.lock`;
  for (let attempt = 0; attempt < 200; attempt += 1) {
    try {
      const fd = openSync(lock, "wx");
      try {
        return body();
      } finally {
        closeSync(fd);
        rmSync(lock, { force: true });
      }
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
  throw new Error(`Fix: ${outDir} stayed locked.`);
}

/** Replace dist file by file. Deleting the directory first drops modules other tests are importing. */
function publish(staging, outDir) {
  const files = filesUnder(staging);
  const keep = new Set(files);
  const scratch = `${outDir}.publish-${process.pid}`;
  withLock(outDir, () => {
    mkdirSync(outDir, { recursive: true });
    rmSync(scratch, { recursive: true, force: true });
    mkdirSync(scratch, { recursive: true });
    try {
      for (const rel of files) {
        const dest = join(outDir, rel);
        mkdirSync(dirname(dest), { recursive: true });
        const tmp = join(scratch, `${rel.replaceAll("/", "_")}.${basename(dest)}`);
        mkdirSync(dirname(tmp), { recursive: true });
        cpSync(join(staging, rel), tmp);
        renameSync(tmp, dest);
      }
      prune(outDir, keep, "");
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
  rmSync(staging, { recursive: true, force: true });
}

function prune(dir, keep, rel) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const next = rel === "" ? name : join(rel, name);
    if (statSync(path).isDirectory()) {
      prune(path, keep, next);
      if (readdirSync(path).length === 0) rmSync(path, { recursive: true, force: true });
      continue;
    }
    if (!keep.has(next)) rmSync(path, { force: true });
  }
}

function spikeModulesReady() {
  const live = join(repo, "spikes/runtime");
  const lockPath = join(live, "package-lock.json");
  const marker = join(live, "node_modules/.trio-lock-hash");
  if (!existsSync(lockPath) || !existsSync(marker)) return false;
  const hash = createHash("sha256").update(readFileSync(lockPath)).digest("hex");
  return readFileSync(marker, "utf8") === hash;
}

// pack-release compiles the spike. npm ci is the slow part, and the test suite
// packs more than once. Install here, during prepare, and leave a lock hash so
// the pack can reuse node_modules.
function ensureSpikeModules() {
  if (spikeModulesReady()) return;
  const live = join(repo, "spikes/runtime");
  withLock(join(live, "node_modules"), () => {
    if (spikeModulesReady()) return;
    const result = spawnSync("npm", ["ci", "--prefix", live], { stdio: "inherit" });
    if (result.status !== 0) throw new Error("npm ci in spikes/runtime failed");
    const hash = createHash("sha256").update(readFileSync(join(live, "package-lock.json"))).digest("hex");
    writeFileSync(join(live, "node_modules/.trio-lock-hash"), hash);
  });
}

export function buildDist(outDir = join(repo, "dist")) {
  ensureSpikeModules();
  const staging = mkdtempSync(join(tmpdir(), "trio-dist-"));
  try {
    const files = extraFiles.map((file) => join(repo, file));
    for (const root of roots) filesIn(join(repo, root), files);
    for (const file of files) {
      const target = join(staging, relative(repo, file).replace(/\.ts$/, ".js"));
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, compile(file));
    }
    for (const file of copiedFiles) {
      const target = join(staging, file);
      mkdirSync(dirname(target), { recursive: true });
      cpSync(join(repo, file), target);
    }
    for (const tree of copiedTrees) {
      cpSync(join(repo, tree), join(staging, tree), { recursive: true });
    }
    // The packed portal serves this file. The installed package does not resolve esbuild.
    // prepare runs from a checkout under node_modules, where Node will not strip TypeScript.
    const chatRoot = mkdtempSync(join(repo, "node_modules/.trio-chat-"));
    try {
      cpSync(join(staging, "platform/graphical-answers/src"), join(chatRoot, "src"), { recursive: true });
      const chatScript = join(staging, "platform/graphical-answers/chat.js");
      const compiledBundle = pathToFileURL(join(chatRoot, "src/bundle.js")).href;
      const built = spawnSync(process.execPath, [
        "--input-type=module",
        "-e",
        `import { writeClientBundle } from ${JSON.stringify(compiledBundle)}; await writeClientBundle(process.env.TRIO_CHAT_BUNDLE, process.env.TRIO_GRAPHICAL_SRC);`,
      ], {
        cwd: repo,
        env: {
          ...process.env,
          TRIO_CHAT_BUNDLE: chatScript,
          TRIO_GRAPHICAL_SRC: join(repo, "platform/graphical-answers/src"),
        },
        encoding: "utf8",
      });
      if (built.status !== 0) {
        throw new Error(built.stderr || built.stdout || "the chat script could not be built");
      }
    } finally {
      rmSync(chatRoot, { recursive: true, force: true });
    }
    if (existsSync(join(repo, ".git"))) {
      const head = spawnSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" });
      const commit = head.status === 0 ? head.stdout.trim() : "";
      if (/^[0-9a-f]{40}$/.test(commit)) {
        writeFileSync(join(staging, "source-commit.json"), JSON.stringify({ commit }, null, 2) + "\n");
      }
    } else if (existsSync(join(outDir, "source-commit.json"))) {
      cpSync(join(outDir, "source-commit.json"), join(staging, "source-commit.json"));
    }
    publish(staging, outDir);
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
}

let direct = false;
try {
  direct = realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
} catch {
  direct = false;
}
if (direct) buildDist();
