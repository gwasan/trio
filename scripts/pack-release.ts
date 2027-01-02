import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";

import { peerExoticTrioDependencies, publishedRuntimeDependencies, runtimeReleaseUrl } from "../platform/gate/src/runtime-pack.ts";

const destination = resolve(process.argv[2] ?? "release");
const root = process.cwd();
const version = (JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string }).version;
const runtimeUrl = runtimeReleaseUrl(version);

function run(command: string, args: readonly string[], cwd: string): void {
  const result = spawnSync(command, args, { cwd, stdio: "inherit" });
  if (result.status !== 0) process.exit(result.status ?? 1);
}


function resolveFixedMtime(): number {
  const envEpoch = process.env.SOURCE_DATE_EPOCH;
  if (envEpoch !== undefined && /^\d+$/.test(envEpoch.trim())) {
    return Number(envEpoch.trim());
  }
  const gitTime = spawnSync("git", ["log", "-1", "--format=%ct"], { cwd: root, encoding: "utf8" });
  if (gitTime.status === 0 && /^\d+$/.test(String(gitTime.stdout ?? "").trim())) {
    return Number(String(gitTime.stdout).trim());
  }
  return 499162500;
}

function readTarString(buf: Buffer, start: number, end: number): string {
  let stop = start;
  while (stop < end && buf[stop] !== 0) stop += 1;
  return buf.subarray(start, stop).toString("utf8");
}

function parsePaxPath(data: Buffer): string | undefined {
  const text = data.toString("utf8");
  let offset = 0;
  while (offset < text.length) {
    const space = text.indexOf(" ", offset);
    if (space === -1) break;
    const len = Number(text.slice(offset, space));
    if (!Number.isFinite(len) || len <= 0) break;
    const record = text.slice(space + 1, offset + len - 1);
    const eq = record.indexOf("=");
    if (eq !== -1 && record.slice(0, eq) === "path") return record.slice(eq + 1);
    offset += len;
  }
  return undefined;
}

function splitTarPath(fullPath: string): { name: string; prefix: string } {
  if (Buffer.byteLength(fullPath, "utf8") <= 100) return { name: fullPath, prefix: "" };
  let splitAt = fullPath.lastIndexOf("/");
  while (splitAt > 0) {
    const prefix = fullPath.slice(0, splitAt);
    const name = fullPath.slice(splitAt + 1);
    if (Buffer.byteLength(prefix, "utf8") <= 155 && Buffer.byteLength(name, "utf8") <= 100) {
      return { name, prefix };
    }
    splitAt = fullPath.lastIndexOf("/", splitAt - 1);
  }
  throw new Error("Fix: archive entry path exceeds ustar limits: " + fullPath);
}

function buildTarHeader(fullPath: string, size: number, mode: number, mtime: number): Buffer {
  const header = Buffer.alloc(512, 0);
  const { name, prefix } = splitTarPath(fullPath);
  header.write(name, 0, 100, "utf8");
  header.write(mode.toString(8).padStart(7, "0") + "\0", 100, 8, "ascii");
  header.write("0000000\0", 108, 8, "ascii");
  header.write("0000000\0", 116, 8, "ascii");
  header.write(size.toString(8).padStart(11, "0") + "\0", 124, 12, "ascii");
  header.write(mtime.toString(8).padStart(11, "0") + "\0", 136, 12, "ascii");
  header.fill(0x20, 148, 156);
  header[156] = 0x30;
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  header.write("0000000\0", 329, 8, "ascii");
  header.write("0000000\0", 337, 8, "ascii");
  if (prefix !== "") header.write(prefix, 345, 155, "utf8");
  let sum = 0;
  for (let i = 0; i < 512; i += 1) sum += header[i]!;
  header.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
  return header;
}

function gitFileModes(): Map<string, number> {
  const listing = execFileSync("git", ["ls-files", "-s", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const modes = new Map<string, number>();
  for (const entry of listing.split("\0")) {
    if (entry === "") continue;
    const tab = entry.indexOf("\t");
    if (tab < 0) continue;
    const gitMode = entry.slice(0, tab).split(" ")[0] ?? "";
    modes.set(entry.slice(tab + 1), gitMode === "100755" ? 0o755 : 0o644);
  }
  return modes;
}

function packagedFileMode(name: string, modes: ReadonlyMap<string, number>): number {
  const rel = name.startsWith("package/") ? name.slice("package/".length) : name;
  const candidates = [rel];
  if (rel.endsWith(".js")) {
    const base = rel.slice(0, -3);
    candidates.push(base + ".ts", "platform/agent-runtime/src/" + base + ".ts");
    if (rel.startsWith("agent/")) candidates.push("spikes/runtime/src/" + base.slice("agent/".length) + ".ts");
  }
  for (const candidate of candidates) {
    const mode = modes.get(candidate);
    if (mode !== undefined) return mode;
  }
  return 0o644;
}

function releaseTestPath(name: string): boolean {
  const rel = name.startsWith("package/") ? name.slice("package/".length) : name;
  if (rel === "config/stacks" || rel.startsWith("config/stacks/")) return false;
  const parts = rel.split("/");
  if (parts.includes("tests") || parts.includes("fixtures")) return true;
  return rel.endsWith(".test.ts") || rel.endsWith(".spec.ts") || rel.endsWith(".test.mjs");
}

function normalizeTarball(tgzPath: string, mtime: number, modes: ReadonlyMap<string, number>): void {
  const raw = gunzipSync(readFileSync(tgzPath));
  const entries: { name: string; mode: number; content: Buffer }[] = [];
  let offset = 0;
  let pendingPath: string | undefined;
  while (offset + 512 <= raw.length) {
    const block = raw.subarray(offset, offset + 512);
    let empty = true;
    for (let i = 0; i < 512; i += 1) {
      if (block[i] !== 0) {
        empty = false;
        break;
      }
    }
    if (empty) break;
    const rawName = readTarString(block, 0, 100);
    const prefix = readTarString(block, 345, 500);
    const headerPath = prefix !== "" ? prefix + "/" + rawName : rawName;
    const size = Number.parseInt(readTarString(block, 124, 136).trim(), 8) || 0;
    const typeFlag = block[156] ?? 0;
    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    const content = Buffer.from(raw.subarray(dataStart, dataEnd));
    offset = dataStart + Math.ceil(size / 512) * 512;
    if (typeFlag === 0x78) {
      pendingPath = parsePaxPath(content);
      continue;
    }
    if (typeFlag === 0x4c) {
      pendingPath = readTarString(content, 0, content.length);
      continue;
    }
    const name = pendingPath ?? headerPath;
    pendingPath = undefined;
    if (typeFlag !== 0x30 && typeFlag !== 0) continue;
    if (releaseTestPath(name)) continue;
    entries.push({ name, mode: packagedFileMode(name, modes), content });
  }
  entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
  const chunks: Buffer[] = [];
  for (const entry of entries) {
    chunks.push(buildTarHeader(entry.name, entry.content.length, entry.mode, mtime));
    chunks.push(entry.content);
    const rem = entry.content.length % 512;
    if (rem !== 0) chunks.push(Buffer.alloc(512 - rem, 0));
  }
  chunks.push(Buffer.alloc(1024, 0));
  const gz = gzipSync(Buffer.concat(chunks), { level: 9 });
  gz[3] = 0;
  gz[4] = 0;
  gz[5] = 0;
  gz[6] = 0;
  gz[7] = 0;
  gz[9] = 3;
  writeFileSync(tgzPath, gz);
}

function writeJson(file: string, value: unknown): void {
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function stageRuntime(dir: string): void {
  // The spike tsconfig maps @trio/runtime to ../../platform/agent-runtime, and package.json
  // uses the same relative file dependency. The scratch keeps that layout.
  const layout = mkdtempSync(join(tmpdir(), "trio-layout-"));
  const scratch = join(layout, "spikes/runtime");
  const live = join(root, "spikes/runtime");
  try {
    mkdirSync(join(layout, "spikes"), { recursive: true });
    cpSync(live, scratch, {
      recursive: true,
      filter: (source) => {
        const relative = source.slice(live.length);
        return (
          relative !== "/node_modules" &&
          !relative.startsWith("/node_modules/") &&
          relative !== "/dist" &&
          !relative.startsWith("/dist/") &&
          relative !== "/.boundary" &&
          !relative.startsWith("/.boundary/")
        );
      },
    });
    cpSync(join(root, "platform/agent-runtime"), join(layout, "platform/agent-runtime"), {
      recursive: true,
      filter: (source) => !source.includes(`${join("platform", "agent-runtime")}/node_modules`),
    });
    const liveModules = join(root, "spikes/runtime/node_modules");
    const marker = join(liveModules, ".trio-lock-hash");
    const lockHash = createHash("sha256").update(readFileSync(join(root, "spikes/runtime/package-lock.json"))).digest("hex");
    if (existsSync(marker) && readFileSync(marker, "utf8") === lockHash) {
      symlinkSync(liveModules, join(scratch, "node_modules"));
    } else {
      run("npm", ["ci"], scratch);
    }
    run("npx", ["tsc", "-p", "tsconfig.json"], scratch);
    cpSync(join(root, "dist/platform/agent-runtime/src"), dir, { recursive: true });
    cpSync(join(scratch, "dist/src"), join(dir, "agent"), { recursive: true });
  } finally {
    rmSync(layout, { recursive: true, force: true });
  }
  cpSync(join(root, "spikes/runtime/config"), join(dir, "config"), { recursive: true });
  mkdirSync(join(dir, "config/schema"), { recursive: true });
  cpSync(join(root, "config/schema/spec.schema.json"), join(dir, "config/schema/spec.schema.json"));
  cpSync(join(root, "deploy/aws"), join(dir, "deploy/aws"), {
    recursive: true,
    filter: (source) => {
      if (source.includes(`${join("deploy", "aws")}/.`) || source.endsWith(".tfstate")) return false;
      const name = source.slice(source.lastIndexOf("/") + 1);
      if (name === "tests" || name === "fixtures") return false;
      if (name.endsWith(".test.mjs") || name.endsWith(".test.ts") || name.endsWith(".spec.ts")) return false;
      return true;
    },
  });
  const spike = JSON.parse(readFileSync(join(root, "spikes/runtime/package.json"), "utf8")) as {
    dependencies?: Record<string, string>;
  };
  const runtimeDeps = peerExoticTrioDependencies(publishedRuntimeDependencies(spike.dependencies ?? {}));
  writeJson(join(dir, "package.json"), {
    name: "@trio/runtime",
    version,
    license: "MIT",
    type: "module",
    exports: {
      ".": "./index.js",
      "./agent": "./agent/index.js",
    },
    dependencies: runtimeDeps.dependencies,
    ...(Object.keys(runtimeDeps.peerDependencies).length > 0 ? { peerDependencies: runtimeDeps.peerDependencies } : {}),
  });
}

function stageGate(dir: string): void {
  const source = join(root, "dist/platform/gate/src");
  const target = join(dir, "src");
  cpSync(source, target, { recursive: true });
  cpSync(join(root, "platform/gate/requirements.txt"), join(dir, "requirements.txt"));
  for (const name of readdirSync(target)) {
    const file = join(target, name);
    if (!name.endsWith(".js")) continue;
    const text = readFileSync(file, "utf8");
    const next = text.replaceAll(/(\.\.\/)+agent-runtime\/src\/[A-Za-z0-9_-]+\.js/g, "@trio/runtime");
    if (next !== text) writeFileSync(file, next);
  }
  const gateDeps = peerExoticTrioDependencies({
    "@trio/runtime": runtimeUrl,
    yaml: "^2.8.1",
  });
  writeJson(join(dir, "package.json"), {
    name: "@trio/gate",
    version,
    license: "MIT",
    type: "module",
    exports: { ".": "./src/index.js" },
    dependencies: gateDeps.dependencies,
    peerDependencies: gateDeps.peerDependencies,
  });
}

// The property files and the walkthrough each pack. flock so one process builds
// the tarballs and the others copy that result. The stamp is file content, so a
// copy outside git still rebuilds when the sources differ.
if (process.env.TRIO_PACK_LOCKED !== "1") {
  const locked = spawnSync(
    "flock",
    ["-x", join(tmpdir(), "trio-pack-release.lock"), process.execPath, ...process.execArgv, ...process.argv.slice(1)],
    {
      cwd: root,
      env: { ...process.env, TRIO_PACK_LOCKED: "1" },
      stdio: "inherit",
    },
  );
  process.exit(locked.status ?? 1);
}

const stampSkip = new Set([
  "node_modules",
  ".git",
  "dist",
  "dist.lock",
  "test-results",
  ".turbo",
  "coverage",
  ".venv",
  ".tools",
  ".terraform",
  ".generated",
  ".tflint.d",
]);

function missing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

function packStamp(): string {
  const hash = createHash("sha256");
  const walk = (dir: string): void => {
    let names: string[];
    try {
      names = readdirSync(dir).sort();
    } catch (error) {
      if (missing(error)) return;
      throw error;
    }
    for (const name of names) {
      // build-dist publishes through dist.publish-<pid> and deletes it. A stamp
      // walk that stats that directory after the delete used to crash the pack.
      if (stampSkip.has(name) || name.startsWith("dist.publish-")) continue;
      const file = join(dir, name);
      let stat;
      try {
        stat = statSync(file);
      } catch (error) {
        if (missing(error)) continue;
        throw error;
      }
      const rel = relative(root, file);
      if (stat.isDirectory()) {
        walk(file);
        continue;
      }
      if (!stat.isFile()) continue;
      hash.update(rel);
      hash.update(String(stat.mode & 0o777));
      try {
        hash.update(readFileSync(file));
      } catch (error) {
        if (missing(error)) continue;
        throw error;
      }
    }
  };
  walk(root);
  for (const [path, mode] of gitFileModes()) {
    hash.update(path);
    hash.update(String(mode));
  }
  return hash.digest("hex");
}

const fixedMtime = resolveFixedMtime();
const releaseNames = [`trio-${version}.tgz`, `trio-runtime-${version}.tgz`, `trio-gate-${version}.tgz`];
const cache = join(tmpdir(), "trio-pack-cache", createHash("sha256").update(packStamp()).update(String(fixedMtime)).digest("hex"));
if (releaseNames.every((name) => existsSync(join(cache, name)))) {
  rmSync(destination, { recursive: true, force: true });
  mkdirSync(destination, { recursive: true });
  for (const name of releaseNames) cpSync(join(cache, name), join(destination, name));
  console.log(`packed ${version} into ${destination}`);
  process.exit(0);
}

const built = spawnSync(process.execPath, ["scripts/build-dist.js"], { cwd: root, stdio: "inherit" });
if (built.status !== 0) process.exit(built.status ?? 1);

rmSync(destination, { recursive: true, force: true });
mkdirSync(destination, { recursive: true });
const stage = join(destination, ".stage");
const runtime = join(stage, "runtime");
const gate = join(stage, "gate");
mkdirSync(runtime, { recursive: true });
mkdirSync(gate, { recursive: true });
stageGate(gate);
stageRuntime(runtime);
run("pnpm", ["pack", "--pack-destination", destination], root);
run("pnpm", ["pack", "--pack-destination", destination], runtime);
run("pnpm", ["pack", "--pack-destination", destination], gate);
const gitModes = gitFileModes();
for (const name of releaseNames) normalizeTarball(join(destination, name), fixedMtime, gitModes);
rmSync(stage, { recursive: true, force: true });
mkdirSync(cache, { recursive: true });
for (const name of releaseNames) cpSync(join(destination, name), join(cache, name));
console.log(`packed ${version} into ${destination}`);
