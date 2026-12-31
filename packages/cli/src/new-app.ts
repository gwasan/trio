import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";

import { parse } from "yaml";

import { resolvedTrioPin } from "./gate-pack.ts";
import { applyAllowBuilds, missingPnpmMessage, omitTrioPrepareAllow, pnpmVersion, releaseTarballSpec, supportedPnpm, unsupportedPnpmMessage } from "./git-build.ts";
import { trioRootFrom, trioVersion } from "./version.ts";
import { resolveTrioWorkflowCommit, trioWorkflowReference } from "./workflow-pin.ts";

/** The gitignore create-trio writes. The packed app drops template/app/.gitignore, so this string is the list. */
export const appGitignore =
  "node_modules/\n.venv/\ndist/\n.next/\nout/\nnext-env.d.ts\n.turbo/\ntest-results/\nmemory.sqlite\n.trio-data/\n*.tsbuildinfo\ndeploy/aws-state/\ndeploy/stack.compose.yaml\ndeploy/Caddyfile\n";

const APP_NAME = /^[a-z][a-z0-9-]{0,31}$/;
const GIT_URL = /^https:\/\/[A-Za-z0-9.-]+(\/[A-Za-z0-9._~!$&'()*+,;=%-]*)+$/;
const OWNER = /^[A-Za-z0-9-]{1,39}$/;

/** Login written when the caller does not pass --owner or TRIO_OWNER. */
export const NEUTRAL_OWNER = "app-owner";

export type CreateAppIdentity = {
  readonly repo?: string;
  readonly owner?: string;
  readonly app?: string;
  readonly region?: string;
  readonly models?: readonly string[];
};

const REGION = /^[a-z]{2}(-[a-z0-9]+)+$/;
const MODEL = /^[a-z0-9][a-z0-9._:-]{0,127}$/;

export function appNameFromDirectory(dir: string): string | undefined {
  const cleaned = basename(dir)
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return APP_NAME.test(cleaned) ? cleaned : undefined;
}

/** Placeholder repository. example.invalid is a reserved name, not an account. */
export function neutralGitUrl(app: string): string {
  return `https://example.invalid/${app}.git`;
}

export type WrittenIdentity = {
  readonly app: string;
  readonly url: string;
  readonly login: string;
};

export function writtenIdentity(dir: string): WrittenIdentity | undefined {
  const document = parse(readFileSync(join(dir, "trio.config.yaml"), "utf8")) as {
    app?: unknown;
    git?: { url?: unknown };
    identities?: readonly { login?: unknown }[];
  };
  const app = document.app;
  const url = document.git?.url;
  const login = document.identities?.[0]?.login;
  if (typeof app !== "string" || typeof url !== "string" || typeof login !== "string") return undefined;
  return { app, url, login };
}

function filled(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

function replaceTokens(dir: string, replacements: ReadonlyMap<string, string>): void {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      replaceTokens(path, replacements);
      continue;
    }
    if (!name.endsWith(".yaml") && !name.endsWith(".yml") && !name.endsWith(".json") && !name.endsWith(".md") && name !== "CODEOWNERS") {
      continue;
    }
    const text = readFileSync(path, "utf8");
    let next = text;
    for (const [token, value] of replacements) {
      if (next.includes(token)) next = next.replaceAll(token, value);
    }
    if (next !== text) writeFileSync(path, next);
  }
}

const TRIO_GIT_COMMIT = /github\.com\/gwasan\/trio\.git#([0-9a-f]{40})/;
const COMMIT = /^[0-9a-f]{40}$/;

function gitHead(root: string): string | undefined {
  if (!existsSync(join(root, ".git"))) return undefined;
  try {
    const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
    return COMMIT.test(sha) ? sha : undefined;
  } catch {
    return undefined;
  }
}

function pathCommit(root: string): string | undefined {
  const match = /(?:git\+|\/)([0-9a-f]{40})(?:\/|$)/.exec(realpathSync(root));
  return match?.[1];
}

function installedTrioCommit(root: string): string | undefined {
  const head = gitHead(root);
  if (head !== undefined) return head;
  const fromPath = pathCommit(root);
  if (fromPath !== undefined) return fromPath;
  const envSha = process.env.GITHUB_SHA;
  return envSha !== undefined && COMMIT.test(envSha) ? envSha : undefined;
}

function syncLockfileSpecifiers(dir: string, dependencies: Record<string, string> | undefined): void {
  const file = join(dir, "pnpm-lock.yaml");
  if (dependencies === undefined || !existsSync(file)) return;
  const lines = readFileSync(file, "utf8").split("\n");
  let inRoot = false;
  let group = "";
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (/^  \S/.test(line)) inRoot = line === "  .:";
    if (!inRoot) continue;
    const groupMatch = /^    (dependencies|devDependencies|optionalDependencies):$/.exec(line);
    if (groupMatch !== null) {
      group = groupMatch[1] ?? "";
      continue;
    }
    if (/^    \S/.test(line)) group = "";
    const nameMatch = /^      ['"]?([^'"]+)['"]?:$/.exec(line);
    if (group === "" || nameMatch === null) continue;
    const spec = dependencies[nameMatch[1] ?? ""];
    const next = lines[index + 1];
    if (spec === undefined || next === undefined || !/^        specifier: /.test(next)) continue;
    lines[index + 1] = "        specifier: " + spec;
  }
  writeFileSync(file, lines.join("\n"));
}

function retargetLockfile(dir: string, commit: string): void {
  const file = join(dir, "pnpm-lock.yaml");
  if (!existsSync(file)) return;
  const text = readFileSync(file, "utf8");
  const current = TRIO_GIT_COMMIT.exec(text)?.[1];
  if (current === undefined || current === commit) return;
  writeFileSync(file, text.replaceAll(current, commit));
}

function writeIdentity(dir: string, app: string, repo: string, owner: string, region?: string, models?: readonly string[]): void {
  const configPath = join(dir, "trio.config.yaml");
  let config = readFileSync(configPath, "utf8")
    .replace(/^app: .+$/m, `app: ${app}`)
    .replace(/^ {2}url: .+$/m, `  url: "${repo}"`)
    .replace(/^ {4}login: .+$/m, `    login: ${owner}`);
  if (region !== undefined) config = config.replace(/^region: .+$/m, `region: ${region}`);
  if (models !== undefined) {
    config = config.replace(/^models:\n(?:  - .+\n)+/m, `models:\n${models.map((id) => `  - ${id}`).join("\n")}\n`);
  }
  writeFileSync(configPath, config);
  const ownersPath = join(dir, "CODEOWNERS");
  writeFileSync(ownersPath, readFileSync(ownersPath, "utf8").replaceAll("@app-owner", `@${owner}`));
}

function relativeFileSpec(spec: string): boolean {
  if (spec.startsWith("https://") || spec.startsWith("http://") || spec.startsWith("/")) return false;
  if (spec.startsWith("file:")) {
    const path = spec.slice("file:".length);
    return path !== "" && !path.startsWith("/");
  }
  return spec.includes(".tgz");
}

function directTarballSpec(spec: string | undefined): string | undefined {
  if (spec === undefined) return undefined;
  if (relativeFileSpec(spec)) return undefined;
  if (spec.includes(".tgz") || spec.startsWith("file:") || spec.startsWith("https://") || spec.startsWith("http://")) {
    return spec;
  }
  return undefined;
}

function localTarballName(version: string, kind: "trio" | "runtime" | "gate"): string {
  if (kind === "trio") return `trio-${version}.tgz`;
  return `trio-${kind}-${version}.tgz`;
}

function installLocalTarballs(dir: string, tgzDir: string, version: string): Record<string, string> | string {
  const source = resolve(tgzDir);
  if (!existsSync(source) || !statSync(source).isDirectory()) {
    return `Fix: --tgz-dir must be a directory that contains ${localTarballName(version, "trio")}.`;
  }
  const required = localTarballName(version, "trio");
  if (!existsSync(join(source, required))) {
    return `Fix: --tgz-dir must contain ${required}.`;
  }
  const destination = join(dir, "tgz");
  mkdirSync(destination, { recursive: true });
  const specs: Record<string, string> = { trio: `file:tgz/${required}` };
  for (const name of readdirSync(source)) {
    if (!/^trio(?:-[a-z]+)?-\d+\.\d+\.\d+\.tgz$/.test(name)) continue;
    cpSync(join(source, name), join(destination, name));
  }
  const runtime = localTarballName(version, "runtime");
  const gate = localTarballName(version, "gate");
  if (existsSync(join(destination, runtime))) specs["@trio/runtime"] = `file:tgz/${runtime}`;
  if (existsSync(join(destination, gate))) specs["@trio/gate"] = `file:tgz/${gate}`;
  return specs;
}

/** Tarball specs the current folder already installed. The generated app depends on each one directly. */
function installedReleaseSpecs(cwd: string): Record<string, string> {
  const file = join(cwd, "package.json");
  if (!existsSync(file)) return {};
  try {
    const installed = JSON.parse(readFileSync(file, "utf8")) as { dependencies?: Record<string, string> };
    const specs: Record<string, string> = {};
    for (const [name, spec] of Object.entries(installed.dependencies ?? {})) {
      if (name !== "trio" && !name.startsWith("@trio/")) continue;
      const direct = directTarballSpec(spec);
      if (direct !== undefined) specs[name] = direct;
    }
    return specs;
  } catch {
    return {};
  }
}

export function createApp(
  dir: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
  identity: CreateAppIdentity = {},
  tgzDir?: string,
): number {
  if (dir === undefined || dir === "") {
    console.error("Fix: create-trio needs a directory.");
    return 1;
  }
  if (existsSync(dir) && readdirSync(dir).length > 0) {
    console.error(`Fix: ${dir} already exists and is not empty.`);
    return 1;
  }
  const named = filled(identity.app);
  const app = named ?? appNameFromDirectory(dir);
  if (app === undefined || !APP_NAME.test(app)) {
    console.error("Fix: the directory name must be a lowercase app name: a letter, then letters, digits, or hyphens, at most 32 characters.");
    return 1;
  }
  const repo = filled(identity.repo) ?? filled(env.TRIO_GIT_URL) ?? neutralGitUrl(app);
  const owner = filled(identity.owner) ?? filled(env.TRIO_OWNER) ?? NEUTRAL_OWNER;
  if (!GIT_URL.test(repo) || repo.includes("@")) {
    console.error("Fix: --repo must be an https URL without credentials. TRIO_GIT_URL is the same value.");
    return 1;
  }
  if (!OWNER.test(owner)) {
    console.error("Fix: --owner must be a GitHub login: letters, digits, and hyphens, at most 39 characters. TRIO_OWNER is the same value.");
    return 1;
  }
  const region = filled(identity.region);
  if (region !== undefined && !REGION.test(region)) {
    console.error("Fix: --region must look like ap-southeast-2.");
    return 1;
  }
  const models = identity.models;
  if (models !== undefined && (models.length === 0 || models.some((id) => !MODEL.test(id)))) {
    console.error("Fix: --models must be a comma-separated list of Bedrock model ids.");
    return 1;
  }
  const pnpm = pnpmVersion(env);
  if (pnpm === undefined || supportedPnpm(pnpm) === undefined) {
    console.error(pnpm === undefined ? missingPnpmMessage() : unsupportedPnpmMessage(pnpm));
    return 1;
  }
  const trio = trioRootFrom(import.meta.url);
  const version = trioVersion(trio);
  if (tgzDir !== undefined) {
    const source = resolve(cwd, tgzDir);
    const required = localTarballName(version, "trio");
    if (!existsSync(source) || !statSync(source).isDirectory() || !existsSync(join(source, required))) {
      console.error(`Fix: --tgz-dir must be a directory that contains ${required}.`);
      return 1;
    }
  }
  mkdirSync(dir, { recursive: true });
  cpSync(join(trio, "template/app"), dir, { recursive: true });
  // pnpm pack stores this script as 0644. A shell skips it, and Turbo then execs
  // corepack's shebang-less pnpm 12 file (Exec format error, os error 8).
  const launcher = join(dir, "bin", "pnpm");
  if (existsSync(launcher)) chmodSync(launcher, 0o755);
  replaceTokens(dir, new Map([["__TRIO_VERSION__", version]]));
  const workflow = join(dir, ".github/workflows/gate.yml");
  if (existsSync(workflow)) {
    const commit = resolveTrioWorkflowCommit(trio, version);
    writeFileSync(
      workflow,
      readFileSync(workflow, "utf8")
        .split("\n")
        .map((line) => line.replace(
          /gwasan\/trio\/\.github\/workflows\/gate-reusable\.yml@[0-9a-f]{40} # v[0-9]+\.[0-9]+\.[0-9]+/,
          () => trioWorkflowReference(commit, version),
        ))
        .join("\n"),
    );
  }
  writeIdentity(dir, app, repo, owner, region, models);
  const npmrc = join(dir, ".npmrc");
  if (!existsSync(npmrc)) writeFileSync(npmrc, "engine-strict=true\nsave-exact=true\n");
  writeFileSync(join(dir, ".gitignore"), appGitignore);
  const local = tgzDir === undefined ? undefined : installLocalTarballs(dir, resolve(cwd, tgzDir), version);
  if (typeof local === "string") {
    console.error(local);
    return 1;
  }
  const release = local ?? installedReleaseSpecs(cwd);
  let pin = release.trio;
  delete release.trio;
  if (pin === undefined) {
    try {
      pin = resolvedTrioPin(version, env, trio);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      console.error("Fix: pack trio from this commit before installing it.");
      return 1;
    }
  }
  const workspace = join(dir, "pnpm-workspace.yaml");
  let workspaceText = applyAllowBuilds(readFileSync(workspace, "utf8"), pnpm);
  // A file: pin is a packed checkout or a local --tgz-dir tarball. The gate
  // compares those apps to the template, which keeps `trio: true`.
  if (releaseTarballSpec(pin)) workspaceText = omitTrioPrepareAllow(workspaceText);
  writeFileSync(workspace, workspaceText);
  const pkgPath = join(dir, "package.json");
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
    name?: string;
    packageManager?: string;
    engines?: Record<string, string>;
    dependencies?: Record<string, string>;
  };
  pkg.name = app;
  pkg.packageManager = `pnpm@${pnpm}`;
  if (pkg.dependencies !== undefined) {
    pkg.dependencies.trio = pin;
    for (const name of Object.keys(release).sort()) {
      const spec = release[name];
      if (spec !== undefined) pkg.dependencies[name] = spec;
    }
  }
  if (pkg.engines !== undefined) pkg.engines.pnpm = pnpm;
  writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);
  if (local !== undefined) {
    const lockfile = join(dir, "pnpm-lock.yaml");
    if (existsSync(lockfile)) rmSync(lockfile);
  } else {
    const commit = installedTrioCommit(trio);
    if (commit !== undefined) retargetLockfile(dir, commit);
    syncLockfileSpecifiers(dir, pkg.dependencies);
  }
  console.log(`created ${dir} on trio ${version}`);
  return 0;
}
