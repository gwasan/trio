import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { createTempDir, deleteTempDir } from "./temp-dir.ts";

const scannableName = /\.(?:ts|tsx|js|jsx|cjs|mjs|mts|cts)$/;

let scannerModule: string | undefined;
const hitCache = new Map<string, ReadonlyMap<string, readonly string[]>>();

/** Directory that contains spikes/runtime, in this repo or in the packed trio package. */
function scannerRoot(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let hop = 0; hop < 8; hop += 1) {
    if (existsSync(join(dir, "spikes/runtime/tsconfig.scan.json"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error("constructor scan needs spikes/runtime/tsconfig.scan.json next to the gate.");
}

/** The typescript install that this module resolves, including a pnpm layout. */
function typescriptBin(): string {
  const entry = fileURLToPath(import.meta.resolve("typescript"));
  let dir = dirname(entry);
  for (let hop = 0; hop < 5; hop += 1) {
    const bin = join(dir, "bin/tsc");
    if (existsSync(bin)) return bin;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error("constructor scan needs the typescript package.");
}

/**
 * Compiles the timer scanner without the rest of spikes/runtime.
 * tsconfig.scan.json lists the scanner files only, so this does not
 * typecheck modules that import @google/adk. The timers gate step still
 * installs that package and compiles the full spike.
 */
export function buildConstructorScanner(): string {
  if (scannerModule !== undefined && existsSync(scannerModule)) return scannerModule;
  const spike = join(scannerRoot(), "spikes/runtime");
  const tsc = typescriptBin();
  const modules = dirname(dirname(dirname(tsc)));
  const outDir = join(tmpdir(), `trio-constructor-scan-${process.pid}`);
  mkdirSync(outDir, { recursive: true });
  const linked = join(outDir, "node_modules");
  if (!existsSync(linked)) symlinkSync(modules, linked, "dir");
  const result = spawnSync(process.execPath, [tsc, "-p", "tsconfig.scan.json", "--outDir", outDir], {
    cwd: spike,
    encoding: "utf8",
    timeout: 120_000,
  });
  if (result.status !== 0) {
    throw new Error(`constructor scan build failed. ${result.stdout ?? ""}${result.stderr ?? ""}`);
  }
  scannerModule = join(outDir, "src/check-timers.js");
  return scannerModule;
}

/** Constructor finding names from scanConstructorSources, keyed by the path that was scanned. */
export function constructorHitNames(files: readonly { fileRel: string; text: string }[]): ReadonlyMap<string, readonly string[]> {
  const scannable = files.filter((file) => scannableName.test(file.fileRel));
  if (scannable.length === 0) return new Map();
  const key = scannable.map((file) => `${file.fileRel}\0${file.text}`).sort().join("\0");
  const seen = hitCache.get(key);
  if (seen !== undefined) return seen;
  const scanner = buildConstructorScanner();
  const dir = createTempDir("trio-ctor-");
  try {
    for (const file of scannable) {
      const dest = join(dir, file.fileRel);
      mkdirSync(join(dest, ".."), { recursive: true });
      writeFileSync(dest, file.text);
    }
    const result = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { scanConstructorSources } from ${JSON.stringify(pathToFileURL(scanner).href)};
         const hits = scanConstructorSources(process.env.SCAN_ROOT);
         process.stdout.write(JSON.stringify(hits.map((hit) => ({ file: String(hit.file).replaceAll("\\\\", "/"), text: hit.text }))));`,
      ],
      { encoding: "utf8", timeout: 20_000, env: { ...process.env, SCAN_ROOT: dir } },
    );
    if (result.status !== 0) throw new Error(`constructor scan failed. ${result.stderr ?? ""}`);
    const hits = JSON.parse(result.stdout) as { file: string; text: string }[];
    const out = new Map<string, string[]>();
    for (const hit of hits) {
      if (hit.text !== "constructor" && !hit.text.endsWith(".constructor")) continue;
      const list = out.get(hit.file) ?? [];
      if (!list.includes(hit.text)) list.push(hit.text);
      out.set(hit.file, list);
    }
    hitCache.set(key, out);
    return out;
  } finally {
    deleteTempDir(dir);
  }
}
