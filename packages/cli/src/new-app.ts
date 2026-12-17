import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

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

export function createApp(dir: string | undefined, env: NodeJS.ProcessEnv = process.env): number {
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
  replaceVersion(dir, version);
  const dotfiles: ReadonlyArray<readonly [string, string]> = [
    [".npmrc", "engine-strict=true\n"],
    [".gitignore", "node_modules/\n.venv/\ndist/\n.turbo/\ntest-results/\n*.tsbuildinfo\n"],
  ];
  for (const [name, contents] of dotfiles) {
    const path = join(dir, name);
    if (!existsSync(path)) writeFileSync(path, contents);
  }
  const workspace = join(dir, "pnpm-workspace.yaml");
  writeFileSync(workspace, applyAllowBuilds(readFileSync(workspace, "utf8"), pnpm));
  const pkgPath = join(dir, "package.json");
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { name?: string; packageManager?: string };
  pkg.name = packageName(dir);
  pkg.packageManager = `pnpm@${pnpm}`;
  writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);
  console.log(`created ${dir} on trio ${version}`);
  return 0;
}
