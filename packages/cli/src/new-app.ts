import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

import { parse } from "yaml";

import { resolvedTrioPin } from "./gate-pack.ts";
import { applyAllowBuilds, missingPnpmMessage, omitTrioPrepareAllow, pnpmVersion, releaseTarballSpec, supportedPnpm, unsupportedPnpmMessage } from "./git-build.ts";
import { trioRootFrom, trioVersion } from "./version.ts";

/** The gitignore create-trio writes. The packed app drops template/app/.gitignore, so this string is the list. */
export const appGitignore =
  "node_modules/\n.venv/\ndist/\n.next/\nout/\nnext-env.d.ts\n.turbo/\ntest-results/\nmemory.sqlite\n*.tsbuildinfo\ndeploy/aws-state/\ndeploy/stack.compose.yaml\ndeploy/Caddyfile\n";

const APP_NAME = /^[a-z][a-z0-9-]{0,31}$/;
const GIT_URL = /^https:\/\/[A-Za-z0-9.-]+(\/[A-Za-z0-9._~!$&'()*+,;=%-]*)+$/;
const OWNER = /^[A-Za-z0-9-]{1,39}$/;

/** Login written when the caller does not pass --owner or TRIO_OWNER. */
export const NEUTRAL_OWNER = "app-owner";

export type CreateAppIdentity = {
  readonly repo?: string;
  readonly owner?: string;
};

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

function writeIdentity(dir: string, app: string, repo: string, owner: string): void {
  const configPath = join(dir, "trio.config.yaml");
  const config = readFileSync(configPath, "utf8")
    .replace(/^app: .+$/m, `app: ${app}`)
    .replace(/^ {2}url: .+$/m, `  url: "${repo}"`)
    .replace(/^ {4}login: .+$/m, `    login: ${owner}`);
  writeFileSync(configPath, config);
  const ownersPath = join(dir, "CODEOWNERS");
  writeFileSync(ownersPath, readFileSync(ownersPath, "utf8").replaceAll("@app-owner", `@${owner}`));
}

function directTarballSpec(spec: string | undefined): string | undefined {
  if (spec === undefined) return undefined;
  if (spec.includes(".tgz") || spec.startsWith("file:") || spec.startsWith("https://") || spec.startsWith("http://")) {
    return spec;
  }
  return undefined;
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
): number {
  if (dir === undefined || dir === "") {
    console.error("Fix: create-trio needs a directory.");
    return 1;
  }
  if (existsSync(dir) && readdirSync(dir).length > 0) {
    console.error(`Fix: ${dir} already exists and is not empty.`);
    return 1;
  }
  const app = appNameFromDirectory(dir);
  if (app === undefined) {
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
  const pnpm = pnpmVersion(env);
  if (pnpm === undefined || supportedPnpm(pnpm) === undefined) {
    console.error(pnpm === undefined ? missingPnpmMessage() : unsupportedPnpmMessage(pnpm));
    return 1;
  }
  const trio = trioRootFrom(import.meta.url);
  const version = trioVersion(trio);
  mkdirSync(dir, { recursive: true });
  cpSync(join(trio, "template/app"), dir, { recursive: true });
  // pnpm pack stores this script as 0644. A shell skips it, and Turbo then execs
  // corepack's shebang-less pnpm 12 file (Exec format error, os error 8).
  const launcher = join(dir, "bin", "pnpm");
  if (existsSync(launcher)) chmodSync(launcher, 0o755);
  replaceTokens(dir, new Map([["__TRIO_VERSION__", version]]));
  writeIdentity(dir, app, repo, owner);
  const npmrc = join(dir, ".npmrc");
  if (!existsSync(npmrc)) writeFileSync(npmrc, "engine-strict=true\n");
  writeFileSync(join(dir, ".gitignore"), appGitignore);
  const release = installedReleaseSpecs(cwd);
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
  if (releaseTarballSpec(pin)) workspaceText = omitTrioPrepareAllow(workspaceText);
  writeFileSync(workspace, workspaceText);
  const pkgPath = join(dir, "package.json");
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
    name?: string;
    packageManager?: string;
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
  writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);
  console.log(`created ${dir} on trio ${version}`);
  return 0;
}
