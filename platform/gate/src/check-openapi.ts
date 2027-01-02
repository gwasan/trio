import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative } from "node:path";

import { externalRepoOnlyWorkspace } from "./external-workspace.ts";
import { isDirectRun } from "./is-main.ts";
import { repoRoot } from "./repo-root.ts";
import { loadRunnerToolchain } from "./runner-toolchain-load.ts";
import { createTempDir, deleteTempDir } from "./temp-dir.ts";
import { approvedTeams } from "./teams.ts";

function toolchainRoot(): string {
  try {
    return repoRoot(import.meta.url);
  } catch {
    return process.cwd();
  }
}

const openapiToolchain = loadRunnerToolchain(toolchainRoot());

export const OASDIFF_VERSION = openapiToolchain.oasdiff.version;

export const OASDIFF_ARCHIVES: Record<string, { readonly asset: string; readonly sha256: string }> = {
  "linux-x64": openapiToolchain.oasdiff["linux-x64"],
  "linux-arm64": openapiToolchain.oasdiff["linux-arm64"],
};

function spectralBin(root: string): string {
  const candidates = [
    join(root, "platform/gate/node_modules/.bin/spectral"),
    join(root, "node_modules/.bin/spectral"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error("Fix: pnpm install so @stoplight/spectral-cli is available to the OpenAPI check.");
}

function ruleset(root: string): string {
  const file = join(root, "platform/gate/openapi.spectral.yaml");
  if (!existsSync(file)) {
    throw new Error("Fix: platform/gate/openapi.spectral.yaml is missing. The OpenAPI check fails closed.");
  }
  return file;
}

function apiBases(root: string): string[] {
  const bases: string[] = [];
  if (existsSync(join(root, "apps"))) bases.push(root);
  const demo = join(root, "template/fixtures/demo");
  if (demo !== root && existsSync(join(demo, "apps"))) bases.push(demo);
  return bases;
}

function teamNames(base: string): string[] {
  const names = new Set<string>(approvedTeams(base));
  const apps = join(base, "apps");
  if (!existsSync(apps)) return [...names].sort();
  for (const name of readdirSync(apps)) {
    if (name.startsWith(".") || name === "node_modules" || name === "platform") continue;
    const api = join(apps, name, "api");
    if (existsSync(api) && statSync(api).isDirectory()) names.add(name);
  }
  return [...names].sort();
}

function display(root: string, base: string, rest: string): string {
  if (base === root) return rest;
  return `${relative(root, base)}/${rest}`;
}

export function specFileProblems(root: string): string[] {
  const bases = apiBases(root);
  if (bases.length === 0) {
    if (externalRepoOnlyWorkspace(root)) return [];
    return ["Fix: apps/ is missing. The OpenAPI check fails closed."];
  }
  const problems: string[] = [];
  for (const base of bases) {
    const external = externalRepoOnlyWorkspace(base);
    for (const team of teamNames(base)) {
      if (external && !existsSync(join(base, "apps", team, "api"))) continue;
      const yaml = display(root, base, `apps/${team}/api/openapi.yaml`);
      if (!existsSync(join(base, "apps", team, "api", "openapi.yaml"))) {
        problems.push(`Fix: add ${yaml}. Deleting a team's OpenAPI document fails the gate.`);
      }
      if (existsSync(join(base, "apps", team, "api", "openapi.json"))) {
        const json = display(root, base, `apps/${team}/api/openapi.json`);
        problems.push(`Fix: remove ${json}. The gate reads ${yaml} and rejects openapi.json.`);
      }
    }
  }
  return problems;
}

export function openApiFiles(root: string): string[] {
  const files: string[] = [];
  for (const base of apiBases(root)) {
    const dir = join(base, "apps");
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) {
      const spec = join(dir, name, "api", "openapi.yaml");
      if (existsSync(spec) && statSync(spec).isFile()) files.push(spec);
    }
  }
  return files.sort();
}

export function spectralProblems(root: string, file: string): string[] {
  const result = spawnSync(
    spectralBin(root),
    ["lint", "--ruleset", ruleset(root), "--fail-severity", "error", file],
    { encoding: "utf8" },
  );
  if (result.error) {
    return [`Fix: Spectral could not lint ${file}. ${result.error.message}`];
  }
  if (result.status === 0) return [];
  const detail = `${result.stdout}${result.stderr}`.trim();
  return [`Fix: ${file} failed Spectral (Apache-2.0) at error severity.\n${detail}`];
}

function sha256(file: string): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

export function oasdiffBin(): string {
  const key = `${process.platform}-${process.arch}`;
  const pinned = OASDIFF_ARCHIVES[key];
  if (pinned === undefined) {
    throw new Error(
      `Fix: oasdiff ${OASDIFF_VERSION} is pinned for linux x64 and linux arm64. This machine is ${key}.`,
    );
  }
  const cache = join(homedir(), ".cache", "trio", `oasdiff-${OASDIFF_VERSION}-${key}`);
  const stamp = `${cache}.sha256`;
  if (existsSync(cache) && existsSync(stamp) && readFileSync(stamp, "utf8").trim() === pinned.sha256) {
    return cache;
  }
  const url = `https://github.com/oasdiff/oasdiff/releases/download/v${OASDIFF_VERSION}/${pinned.asset}`;
  const dir = createTempDir("trio-oasdiff-");
  try {
    const archive = join(dir, "oasdiff.tar.gz");
    const downloaded = spawnSync("curl", ["-fsSL", "--retry", "3", "--retry-delay", "2", "-o", archive, url], {
      encoding: "utf8",
    });
    if (downloaded.status !== 0) {
      throw new Error(`Fix: could not download ${url}. ${downloaded.stderr}`);
    }
    const hash = sha256(archive);
    if (hash !== pinned.sha256) {
      throw new Error(`Fix: oasdiff ${OASDIFF_VERSION} checksum mismatch. Expected ${pinned.sha256}, got ${hash}.`);
    }
    const extracted = spawnSync("tar", ["-xzf", archive, "-C", dir], { encoding: "utf8" });
    if (extracted.status !== 0) {
      throw new Error(`Fix: could not unpack oasdiff. ${extracted.stderr}`);
    }
    const binary = join(dir, "oasdiff");
    if (!existsSync(binary)) {
      throw new Error("Fix: the oasdiff archive did not contain an oasdiff binary.");
    }
    mkdirSync(dirname(cache), { recursive: true });
    copyFileSync(binary, cache);
    chmodSync(cache, 0o755);
    writeFileSync(stamp, `${pinned.sha256}\n`);
    return cache;
  } finally {
    deleteTempDir(dir);
  }
}

/**
 * oasdiff --fail-on MISSING-VERSION-BUMP exits 0 when there is no breaking
 * change, or when info.version allows the break (a major bump; on 0.y.z the
 * tool treats the second component as that bump). Any other exit fails.
 */
export function breakingProblems(baseFile: string, revisionFile: string): string[] {
  const result = spawnSync(
    oasdiffBin(),
    ["breaking", "--fail-on", "MISSING-VERSION-BUMP", "--color", "never", "--format", "text", baseFile, revisionFile],
    { encoding: "utf8" },
  );
  if (result.error) {
    return [`Fix: oasdiff could not compare ${revisionFile}. ${result.error.message}`];
  }
  if (result.status === 0) return [];
  const detail = `${result.stdout}${result.stderr}`.trim();
  return [
    `Fix: ${revisionFile} has a breaking OpenAPI change and did not bump the major version (oasdiff ${OASDIFF_VERSION}, Apache-2.0).\n${detail}`,
  ];
}

function resolveBase(root: string, env: NodeJS.ProcessEnv): string {
  const base = env.BASE_SHA;
  if (base !== undefined && base !== "") return base;
  for (const candidate of ["origin/main", "main"]) {
    const found = spawnSync("git", ["rev-parse", "--verify", candidate], { cwd: root, encoding: "utf8" });
    if (found.status === 0) return candidate;
  }
  throw new Error("Fix: no main ref. The OpenAPI check fails closed.");
}

function baseText(root: string, rev: string, file: string): { readonly text: string } | { readonly missing: true } {
  const result = spawnSync("git", ["show", `${rev}:${file}`], { cwd: root, encoding: "utf8" });
  if (result.status === 0) return { text: result.stdout };
  const detail = `${result.stderr}`;
  if (/does not exist|exists on disk, but not in|Path .* does not exist/i.test(detail)) {
    return { missing: true };
  }
  throw new Error(`Fix: git show ${rev}:${file} failed. The OpenAPI check fails closed.\n${detail}`);
}

export function openApiProblems(root: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const problems = specFileProblems(root);
  const files = openApiFiles(root);
  if (files.length === 0) return problems;
  const base = resolveBase(root, env);
  for (const file of files) {
    problems.push(...spectralProblems(root, file));
    const rel = relative(root, file).replaceAll("\\", "/");
    const previous = baseText(root, base, rel);
    if ("missing" in previous) continue;
    const dir = createTempDir("trio-openapi-");
    try {
      const baseFile = join(dir, "base.yaml");
      writeFileSync(baseFile, previous.text);
      problems.push(...breakingProblems(baseFile, file));
    } finally {
      deleteTempDir(dir);
    }
  }
  return problems;
}

if (isDirectRun(import.meta.url)) {
  try {
    const problems = openApiProblems(repoRoot(import.meta.url), process.env);
    if (problems.length === 0) {
      console.log("openapi: ok");
    } else {
      for (const problem of problems) console.error(problem);
      process.exit(1);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "openapi check failed";
    console.error(message);
    process.exit(1);
  }
}
