import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import { relocatedPath } from "../../../migrations/0.1.0.ts";
import { applyAllowBuilds, missingPnpmMessage, pinPackageManager, pnpmVersion, supportedPnpm, unsupportedPnpmMessage } from "./git-build.ts";
import { compareSemver, parseSemver } from "./semver.ts";
import { trioRootFrom, trioVersion } from "./version.ts";
import { resolveTrioWorkflowCommit, trioWorkflowReference } from "./workflow-pin.ts";

export type Migration = {
  readonly to: string;
  migrate(files: ReadonlyMap<string, string>): Map<string, string>;
};

const skip = new Set(["node_modules", ".git", ".venv", "dist", "test-results"]);

function textFiles(root: string, dir: string, files: Map<string, string>, binary: Map<string, Buffer>): void {
  for (const name of readdirSync(dir)) {
    if (skip.has(name)) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      textFiles(root, path, files, binary);
      continue;
    }
    const text = readFileSync(path);
    const relative = path.slice(root.length + 1);
    if (text.includes(0)) binary.set(relative, text);
    else files.set(relative, text.toString("utf8"));
  }
}

function moveBinaries(root: string, binary: ReadonlyMap<string, Buffer>): void {
  for (const [relative, bytes] of binary) {
    const dest = relocatedPath(relative);
    const path = join(root, relative);
    if (dest === undefined || dest === relative) {
      if (dest === undefined && existsSync(path)) {
        unlinkSync(path);
        removeEmpty(root, relative);
      }
      continue;
    }
    const target = join(root, dest);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, bytes);
    if (existsSync(path)) unlinkSync(path);
    removeEmpty(root, relative);
  }
}

const leftover = new Set(["node_modules", ".turbo", "dist", "test-results"]);

function removeEmpty(root: string, relative: string): void {
  let dir = dirname(relative);
  while (dir !== "." && dir !== "") {
    const path = join(root, dir);
    if (!existsSync(path)) break;
    const names = readdirSync(path);
    if (names.length > 0 && !names.every((name) => leftover.has(name))) break;
    rmSync(path, { recursive: true, force: true });
    dir = dirname(dir);
  }
}

function pin(root: string): string {
  const text = readFileSync(join(root, "trio.config.yaml"), "utf8");
  const match = /^trio:\s*"?([0-9]+\.[0-9]+\.[0-9]+)"?\s*$/m.exec(text);
  if (match?.[1] === undefined || parseSemver(match[1]) === undefined) {
    throw new Error("Fix: trio.config.yaml must pin trio to a semver X.Y.Z.");
  }
  return match[1];
}

function writePin(root: string, version: string, workflowReference: string): void {
  const file = join(root, "trio.config.yaml");
  const text = readFileSync(file, "utf8");
  writeFileSync(file, text.replace(/^trio:\s*"?[0-9]+\.[0-9]+\.[0-9]+"?/m, () => 'trio: "' + version + '"'));
  const workflow = join(root, ".github/workflows/gate.yml");
  if (!existsSync(workflow)) return;
  const body = readFileSync(workflow, "utf8");
  writeFileSync(
    workflow,
    body.replace(
      /gwasan\/trio\/\.github\/workflows\/gate-reusable\.yml@(?:v[0-9]+\.[0-9]+\.[0-9]+|[0-9a-f]{40})(?:[ \t]+# v[0-9]+\.[0-9]+\.[0-9]+)?/g,
      () => workflowReference,
    ),
  );
}

export async function upgrade(version: string | undefined, root: string, env: NodeJS.ProcessEnv = process.env): Promise<number> {
  if (!existsSync(join(root, "trio.config.yaml"))) {
    console.error("Fix: run trio upgrade inside an app created by create-trio.");
    return 1;
  }
  const trio = trioRootFrom(import.meta.url);
  const target = version ?? trioVersion(trio);
  if (parseSemver(target) === undefined) {
    console.error("Fix: trio upgrade needs a semver X.Y.Z.");
    return 1;
  }
  const current = pin(root);
  let workflowReference = "";
  if (existsSync(join(root, ".github/workflows/gate.yml"))) {
    try {
      workflowReference = trioWorkflowReference(resolveTrioWorkflowCommit(trio, target), target);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      return 1;
    }
  }
  const before = new Map<string, string>();
  const binary = new Map<string, Buffer>();
  textFiles(root, root, before, binary);
  let files = new Map(before);
  let moveOldBinaries = false;
  const dir = join(trio, "migrations");
  const names = existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith(".ts")).sort() : [];
  for (const name of names) {
    const emitted = join(trio, "dist/migrations", name.replace(/\.ts$/, ".js"));
    const source = join(dir, name);
    const href = pathToFileURL(existsSync(emitted) ? emitted : source).href;
    const loaded = (await import(href)) as Partial<Migration>;
    if (typeof loaded.to !== "string" || typeof loaded.migrate !== "function") {
      console.error(`Fix: ${name} must export to and migrate.`);
      return 1;
    }
    if (compareSemver(current, loaded.to) < 0 && compareSemver(loaded.to, target) <= 0) {
      files = loaded.migrate(files);
      if (name === "0.1.0.ts") moveOldBinaries = true;
    }
  }
  const pnpm = pnpmVersion(env);
  if (pnpm === undefined || supportedPnpm(pnpm) === undefined) {
    console.error(pnpm === undefined ? missingPnpmMessage() : unsupportedPnpmMessage(pnpm));
    return 1;
  }
  const workspace = files.get("pnpm-workspace.yaml");
  if (workspace !== undefined) files.set("pnpm-workspace.yaml", applyAllowBuilds(workspace, pnpm));
  const manifest = files.get("package.json");
  if (manifest !== undefined) files.set("package.json", pinPackageManager(manifest, pnpm));
  const npmrc = files.get(".npmrc") ?? "engine-strict=true\n";
  const npmLines = npmrc.split("\n").filter((line) => !/^\s*save-exact\s*=/.test(line));
  while (npmLines.length > 0 && npmLines[npmLines.length - 1] === "") npmLines.pop();
  npmLines.push("save-exact=true");
  files.set(".npmrc", npmLines.join("\n") + "\n");
  for (const relative of before.keys()) {
    if (files.has(relative)) continue;
    const path = join(root, relative);
    if (existsSync(path)) unlinkSync(path);
    removeEmpty(root, relative);
  }
  for (const [relative, next] of files) {
    if (before.get(relative) === next) continue;
    const path = join(root, relative);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, next);
  }
  if (moveOldBinaries) moveBinaries(root, binary);
  writePin(root, target, workflowReference);
  refreshRuntimePin(root, target);
  refreshTarballPins(root, target);
  refreshDeployTemplates(root, trio);
  console.log(`upgraded ${current} -> ${target}`);
  return 0;
}

function refreshRuntimePin(root: string, version: string): void {
  const workspace = join(root, "pnpm-workspace.yaml");
  if (existsSync(workspace)) {
    const text = readFileSync(workspace, "utf8");
    const next = text.replace(/("@trio\/runtime":\s*")[0-9]+\.[0-9]+\.[0-9]+(")/g, `$1${version}$2`);
    if (next !== text) writeFileSync(workspace, next);
  }
  const readme = join(root, "README.md");
  if (!existsSync(readme)) return;
  const text = readFileSync(readme, "utf8");
  const next = text
    .replaceAll(/trio-runtime-[0-9]+\.[0-9]+\.[0-9]+\.tgz/g, `trio-runtime-${version}.tgz`)
    .replaceAll(/releases\/download\/v[0-9]+\.[0-9]+\.[0-9]+\/trio-runtime-/g, `releases/download/v${version}/trio-runtime-`);
  if (next !== text) writeFileSync(readme, next);
}

function refreshTarballPins(root: string, version: string): void {
  const files = new Map<string, string>();
  const binary = new Map<string, Buffer>();
  textFiles(root, root, files, binary);
  for (const [relative, text] of files) {
    if (relative !== "package.json" && !relative.endsWith("/package.json")) continue;
    const next = text.replaceAll(/(tgz\/trio(?:-(?:runtime|gate))?-)[0-9]+\.[0-9]+\.[0-9]+(\.tgz)/g, `$1${version}$2`);
    if (next !== text) writeFileSync(join(root, relative), next);
  }
}

function refreshDeployTemplates(root: string, trio: string): void {
  for (const name of [
    "app-stack.mjs",
    "app-stack.d.mts",
    "render-stack.mjs",
    "agent.Dockerfile",
    "agent.mjs",
    "bedrock.mjs",
    "bedrock.d.mts",
    "portal.Dockerfile",
  ]) {
    const source = join(trio, "template/app/deploy", name);
    if (!existsSync(source)) continue;
    const dest = join(root, "deploy", name);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, readFileSync(source));
  }
}
