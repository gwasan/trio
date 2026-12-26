import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";

import { createTempDir } from "./temp-dir.ts";

let ownedShimDir: string | undefined;

export function sharedPnpmStoreDir(): string {
  const named = process.env.TRIO_PNPM_STORE;
  const dir = named !== undefined && named !== "" ? named : join(tmpdir(), "trio-shared-pnpm-store");
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function pnpmStoreEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const store = sharedPnpmStoreDir();
  return {
    ...base,
    CI: "true",
    TRIO_PNPM_STORE: store,
    npm_config_store_dir: store,
  };
}

function processShimDir(): string {
  if (ownedShimDir !== undefined) return ownedShimDir;
  ownedShimDir = createTempDir("trio-pnpm-store-shim-");
  return ownedShimDir;
}

function writeIfChanged(path: string, content: string, mode?: number): void {
  if (existsSync(path) && readFileSync(path, "utf8") === content) return;
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, content);
  if (mode !== undefined) chmodSync(tmp, mode);
  renameSync(tmp, path);
}

function shimRealPath(pnpmPath: string): string | undefined {
  const sidecar = join(dirname(pnpmPath), "pnpm.real");
  if (!existsSync(sidecar)) return undefined;
  const real = readFileSync(sidecar, "utf8").trim();
  return real === "" ? undefined : real;
}

function resolveRealPnpm(path: string): string | undefined {
  let current = path;
  for (let depth = 0; depth < 8; depth += 1) {
    const sidecar = join(dirname(current), "pnpm.real");
    if (existsSync(sidecar)) {
      const next = shimRealPath(current);
      if (next === undefined || next === current) return undefined;
      current = next;
      continue;
    }
    return existsSync(current) ? current : undefined;
  }
  return undefined;
}

function pnpmOnPath(pathValue: string | undefined): string | undefined {
  for (const dir of (pathValue ?? "").split(delimiter)) {
    if (dir === "") continue;
    const candidate = join(dir, "pnpm");
    if (!existsSync(candidate)) continue;
    const real = resolveRealPnpm(candidate);
    if (real !== undefined) return real;
  }
  const result = spawnSync("sh", ["-c", "command -v pnpm"], {
    encoding: "utf8",
    env: { ...process.env, PATH: pathValue ?? "" },
  });
  const found = (result.stdout ?? "").trim();
  return found === "" ? undefined : resolveRealPnpm(found);
}

function shimScript(realPnpm: string, store: string): string {
  const real = JSON.stringify(realPnpm);
  const storeDir = JSON.stringify(store);
  return `#!/bin/sh
cmd=""
skip=0
for arg in "$@"; do
  if [ "$skip" -eq 1 ]; then
    skip=0
    continue
  fi
  case "$arg" in
    --dir|--filter|-C|--prefix|--workspace-concurrency|--store-dir|--config.cacheDir)
      skip=1
      continue
      ;;
    -*)
      continue
      ;;
    *)
      cmd="$arg"
      break
      ;;
  esac
done
case "$cmd" in
  install|i|add|remove|rm|uninstall|update|up|upgrade|fetch|import|prune|rebuild|link|unlink|dedupe|store|patch|patch-commit|deploy)
    exec ${real} --store-dir ${storeDir} "$@"
    ;;
esac
exec ${real} "$@"
`;
}

export function pnpmStoreShimDir(realPnpm: string, shimDir: string): string {
  const resolved = resolveRealPnpm(realPnpm);
  if (resolved === undefined) {
    throw new Error("Fix: the pnpm store shim needs a real pnpm binary.");
  }
  mkdirSync(shimDir, { recursive: true });
  const shim = join(shimDir, "pnpm");
  if (resolved === shim) {
    throw new Error("Fix: the pnpm store shim cannot wrap itself.");
  }
  writeIfChanged(join(shimDir, "pnpm.real"), `${resolved}\n`);
  writeIfChanged(shim, shimScript(resolved, sharedPnpmStoreDir()), 0o755);
  return shimDir;
}

export function withSharedPnpmStore(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = pnpmStoreEnv(base);
  const real = pnpmOnPath(env.PATH);
  if (real === undefined) return env;
  const shimDir = pnpmStoreShimDir(real, processShimDir());
  const parts = (env.PATH ?? "").split(delimiter).filter((part) => part !== "" && part !== shimDir);
  env.PATH = `${shimDir}${delimiter}${parts.join(delimiter)}`;
  return env;
}

export function envWithPnpmStore(base: NodeJS.ProcessEnv, realPnpm: string, shimDir: string): NodeJS.ProcessEnv {
  const env = pnpmStoreEnv(base);
  env.PATH = `${pnpmStoreShimDir(realPnpm, shimDir)}${delimiter}${env.PATH ?? ""}`;
  return env;
}
