import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

import { resolvedTrioPin } from "./gate-pack.ts";

/** The gitignore create-trio writes. The packed app drops template/app/.gitignore, so this string is the list. */
export const appGitignore =
  "node_modules/\n.venv/\ndist/\n.next/\nout/\nnext-env.d.ts\n.turbo/\ntest-results/\nmemory.sqlite\n*.tsbuildinfo\n";
import { applyAllowBuilds, missingPnpmMessage, pnpmVersion, supportedPnpm, unsupportedPnpmMessage } from "./git-build.ts";
import { trioRootFrom, trioVersion } from "./version.ts";

function packageName(dir: string): string {
  const cleaned = basename(dir)
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned === "" ? "trio-app" : cleaned;
}

function replaceVersion(dir: string, version: string): void {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      replaceVersion(path, version);
      continue;
    }
    if (!name.endsWith(".yaml") && !name.endsWith(".yml") && !name.endsWith(".json") && !name.endsWith(".md")) {
      continue;
    }
    const text = readFileSync(path, "utf8");
    if (!text.includes("__TRIO_VERSION__")) continue;
    writeFileSync(path, text.replaceAll("__TRIO_VERSION__", version));
  }
}

function releaseTrioSpec(cwd: string): string | undefined {
  const file = join(cwd, "package.json");
  if (!existsSync(file)) return undefined;
  try {
    const installed = JSON.parse(readFileSync(file, "utf8")) as { dependencies?: Record<string, string> };
    const spec = installed.dependencies?.trio;
    if (spec === undefined) return undefined;
    if (spec.includes(".tgz") || spec.startsWith("file:") || spec.startsWith("https://") || spec.startsWith("http://")) {
      return spec;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export function createApp(dir: string | undefined, env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): number {
  if (dir === undefined || dir === "") {
    console.error("Fix: create-trio needs a directory.");
    return 1;
  }
  if (existsSync(dir) && readdirSync(dir).length > 0) {
    console.error(`Fix: ${dir} already exists and is not empty.`);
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
  replaceVersion(dir, version);
  const npmrc = join(dir, ".npmrc");
  if (!existsSync(npmrc)) writeFileSync(npmrc, "engine-strict=true\n");
  writeFileSync(join(dir, ".gitignore"), appGitignore);
  const workspace = join(dir, "pnpm-workspace.yaml");
  writeFileSync(workspace, applyAllowBuilds(readFileSync(workspace, "utf8"), pnpm));
  const pkgPath = join(dir, "package.json");
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
    name?: string;
    packageManager?: string;
    dependencies?: Record<string, string>;
  };
  pkg.name = packageName(dir);
  pkg.packageManager = `pnpm@${pnpm}`;
  const release = releaseTrioSpec(cwd);
  if (pkg.dependencies !== undefined) {
    if (release !== undefined) pkg.dependencies.trio = release;
    else {
      try {
        pkg.dependencies.trio = resolvedTrioPin(version, env, trio);
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        console.error("Fix: pack trio from this commit before installing it.");
        return 1;
      }
    }
  }
  writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);
  console.log(`created ${dir} on trio ${version}`);
  return 0;
}
