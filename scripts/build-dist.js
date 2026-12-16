import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const roots = [
  "packages/cli/src",
  "platform/gate/src",
  "platform/portal/src",
  "platform/agent-runtime/src",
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
const copiedFiles = ["platform/gate/src/spec-schema-worker.py"];

function filesIn(dir, found) {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "tests" || name === "fixtures") continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      filesIn(path, found);
      continue;
    }
    if (name.endsWith(".ts") && !name.endsWith(".test.ts")) found.push(path);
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

function moveIntoPlace(staging, outDir) {
  try {
    renameSync(staging, outDir);
  } catch (error) {
    if (error?.code !== "EXDEV") throw error;
    mkdirSync(outDir, { recursive: true });
    cpSync(staging, outDir, { recursive: true });
    rmSync(staging, { recursive: true, force: true });
  }
}

export function buildDist(outDir = join(repo, "dist")) {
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
    rmSync(outDir, { recursive: true, force: true });
    moveIntoPlace(staging, outDir);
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
