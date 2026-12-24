import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";

import { peerExoticTrioDependencies, publishedRuntimeDependencies, runtimeReleaseUrl } from "../platform/gate/src/runtime-pack.ts";

const destination = resolve(process.argv[2] ?? "release");
const root = process.cwd();
const version = (JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string }).version;
const runtimeUrl = runtimeReleaseUrl(version);

function run(command: string, args: readonly string[], cwd: string): void {
  const result = spawnSync(command, args, { cwd, stdio: "inherit" });
  if (result.status !== 0) process.exit(result.status ?? 1);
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
    filter: (source) => !source.includes(`${join("deploy", "aws")}/.`) && !source.endsWith(".tfstate"),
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
  return hash.digest("hex");
}

const releaseNames = [`trio-${version}.tgz`, `trio-runtime-${version}.tgz`, `trio-gate-${version}.tgz`];
const cache = join(tmpdir(), "trio-pack-cache", packStamp());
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
rmSync(stage, { recursive: true, force: true });
mkdirSync(cache, { recursive: true });
for (const name of releaseNames) cpSync(join(destination, name), join(cache, name));
console.log(`packed ${version} into ${destination}`);
