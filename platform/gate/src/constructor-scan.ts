import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { createTempDir, deleteTempDir } from "./temp-dir.ts";

const scannableName = /\.(?:ts|tsx|js|jsx|cjs|mjs|mts|cts)$/;
const scannerFiles = ["check-timers.js", "banned-identifiers.js", "scheduler.js", "check-timers-cli.js"];

let scannerModule: string | undefined;
const hitCache = new Map<string, ReadonlyMap<string, readonly string[]>>();

function repoFromGateSrc(here: string): string {
  const normalized = here.replaceAll("\\", "/");
  if (normalized.endsWith("/dist/platform/gate/src")) return join(here, "../../../..");
  return join(here, "../../..");
}

/** Copy the compiled scanner out of dist. A test rebuild deletes dist while a scan is starting. */
function snapshotScanner(sourceDir: string): string {
  const parent = join(repoFromGateSrc(dirname(fileURLToPath(import.meta.url))), ".scanner");
  mkdirSync(parent, { recursive: true });
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const stable = mkdtempSync(join(parent, "snap-"));
    try {
      for (const name of scannerFiles) copyFileSync(join(sourceDir, name), join(stable, name));
      const banned = readFileSync(join(stable, "banned-identifiers.js"), "utf8");
      const timers = readFileSync(join(stable, "check-timers.js"), "utf8");
      if (
        banned.includes("export const PROTOTYPE_ESCAPE_NAMES") &&
        timers.includes("export function scanConstructorSources")
      ) {
        return join(stable, "check-timers.js");
      }
    } catch {
      // dist was replaced between the exists check and the copy.
    }
    rmSync(stable, { recursive: true, force: true });
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  }
  throw new Error("constructor scan needs dist/spikes/runtime/src/check-timers.js. Run pnpm install.");
}

/**
 * The scanner compiled into dist by scripts/build-dist.js.
 * From platform/gate/src the file is under dist/. From dist/platform/gate/src it is a sibling of platform/.
 * The packed CLI loads this file and does not compile TypeScript at check time.
 */
export function buildConstructorScanner(): string {
  if (scannerModule !== undefined && existsSync(scannerModule)) return scannerModule;
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(here, "../../../spikes/runtime/src/check-timers.js"),
    join(here, "../../../dist/spikes/runtime/src/check-timers.js"),
  ];
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    scannerModule = snapshotScanner(dirname(candidate));
    return scannerModule;
  }
  throw new Error("constructor scan needs dist/spikes/runtime/src/check-timers.js. Run pnpm install.");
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
