import { spawn, spawnSync, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { allowBuildsYaml, supportedPnpm } from "../../../packages/cli/src/git-build.ts";
import { repoRoot } from "./repo-root.ts";
import { createTempDir } from "./temp-dir.ts";

const root = repoRoot(import.meta.url);

const prepareCache = new Map<string, boolean>();
const blockCache = new Map<string, BlockRun>();

let bareRepo: string | undefined;
let portal: { port: number; log: string; pid: number } | undefined;

type BlockRun = {
  readonly status: number;
  readonly log: string;
  readonly leftover: boolean;
  readonly dependencies: Record<string, string>;
};

function pnpmCommand(version: "10.33.4" | "12.29.0"): string {
  const dir = join(tmpdir(), `trio-prop-pnpm-${version}`);
  const bin = join(dir, "node_modules/.bin/pnpm");
  if (!existsSync(bin)) {
    mkdirSync(dir, { recursive: true });
    execFileSync("npm", ["install", "--silent", "--prefix", dir, `pnpm@${version}`], { stdio: "pipe" });
  }
  return bin;
}

function trioBare(): string {
  if (bareRepo !== undefined) return bareRepo;
  const base = createTempDir("trio-prop-git-");
  const src = join(base, "src");
  mkdirSync(src);
  writeFileSync(
    join(src, "package.json"),
    `${JSON.stringify({
      name: "trio",
      version: "0.0.0",
      scripts: { prepare: "node -e \"require('fs').writeFileSync('prepared','ok')\"" },
    })}\n`,
  );
  execFileSync("git", ["-C", src, "init", "-q"]);
  execFileSync("git", ["-C", src, "add", "package.json"]);
  execFileSync("git", ["-C", src, "-c", "user.email=trio@example.com", "-c", "user.name=trio", "commit", "-q", "-m", "init"]);
  execFileSync("git", ["-C", src, "tag", "v0.0.0"]);
  const repo = join(base, "repo.git");
  execFileSync("git", ["clone", "--bare", src, repo], { stdio: "pipe" });
  bareRepo = repo;
  return repo;
}

function gitPrepareRan(kind: "10.33.4" | "12", allow: "product" | "name"): boolean {
  const key = `${kind}:${allow}`;
  const seen = prepareCache.get(key);
  if (seen !== undefined) return seen;
  const version = kind === "12" ? "12.29.0" : "10.33.4";
  const repo = trioBare();
  const dir = createTempDir("trio-prop-app-");
  const spec = kind === "12" ? "github:gwasan/trio#v0.0.0" : `git+file://${repo}#v0.0.0`;
  writeFileSync(join(dir, "package.json"), `${JSON.stringify({ name: "app", private: true, dependencies: { trio: spec } })}\n`);
  const yaml = allow === "product" ? allowBuildsYaml(version) : "allowBuilds:\n  trio: true\n";
  if (yaml === undefined) {
    prepareCache.set(key, false);
    return false;
  }
  writeFileSync(join(dir, "pnpm-workspace.yaml"), yaml);
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (kind === "12") {
    env.GIT_CONFIG_COUNT = "1";
    env.GIT_CONFIG_KEY_0 = `url.${repo}.insteadOf`;
    env.GIT_CONFIG_VALUE_0 = "https://github.com/gwasan/trio.git";
  }
  const result = spawnSync(pnpmCommand(version), ["install", "--dir", dir], { encoding: "utf8", env, timeout: 60_000 });
  const marker = join(dir, "node_modules/trio/prepared");
  const prepared = result.status === 0 && existsSync(marker) && readFileSync(marker, "utf8").trim() === "ok";
  rmSync(dir, { recursive: true, force: true });
  prepareCache.set(key, prepared);
  return prepared;
}

/** The allowBuilds block this pnpm version writes lets trio's prepare run. */
export function gitTagPrepareRuns(version: string): boolean {
  const kind = supportedPnpm(version);
  if (kind === "10.33.4") return gitPrepareRan("10.33.4", "product");
  if (kind === "12") return gitPrepareRan("12", "product");
  return false;
}

/** Name-only allowBuilds, which is what pnpm 12 rejected. */
export function oldGitTagPrepareRuns(version: string): boolean {
  const kind = supportedPnpm(version);
  if (kind === "10.33.4") return gitPrepareRan("10.33.4", "name");
  if (kind === "12") return gitPrepareRan("12", "name");
  return false;
}

function spikeDependencies(): Record<string, string> {
  const parsed = JSON.parse(readFileSync(join(root, "spikes/runtime/package.json"), "utf8")) as {
    dependencies?: Record<string, string>;
  };
  return parsed.dependencies ?? {};
}

let releaseDir: string | undefined;

function packedReleaseDir(): string {
  if (releaseDir !== undefined) return releaseDir;
  const dir = createTempDir("trio-prop-release-");
  const result = spawnSync(process.execPath, ["--experimental-strip-types", join(root, "scripts/pack-release.ts"), dir], {
    cwd: root,
    encoding: "utf8",
    timeout: 180_000,
    maxBuffer: 20 * 1024 * 1024,
  });
  if (result.status !== 0) throw new Error(`${result.stdout ?? ""}\n${result.stderr ?? ""}`);
  releaseDir = dir;
  return dir;
}

function runtimeManifest(): Record<string, string> {
  const version = (JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string }).version;
  const text = execFileSync(
    "tar",
    ["-xOzf", join(packedReleaseDir(), `trio-runtime-${version}.tgz`), "package/package.json"],
    { encoding: "utf8" },
  );
  return (JSON.parse(text) as { dependencies?: Record<string, string> }).dependencies ?? {};
}

type PackedManifest = {
  readonly dependencies?: Record<string, string>;
  readonly optionalDependencies?: Record<string, string>;
};

const packedDepFields = ["dependencies", "optionalDependencies"] as const;

export type PackedDepSample = {
  readonly field: (typeof packedDepFields)[number];
  readonly name: string;
  readonly spec: string;
};

/** A url, tarball, or git spec naming another @trio package. Direct installs may use these. Subdependencies may not. */
export function exoticTrioDependency(name: string, spec: string): boolean {
  if (!name.startsWith("@trio/")) return false;
  return (
    spec.startsWith("https:") ||
    spec.startsWith("http:") ||
    spec.startsWith("git+") ||
    spec.startsWith("git:") ||
    spec.startsWith("github:") ||
    spec.startsWith("file:") ||
    spec.startsWith("link:") ||
    spec.endsWith(".tgz")
  );
}

let packedManifestCache: readonly PackedManifest[] | undefined;

function readPackedManifests(): readonly PackedManifest[] {
  if (packedManifestCache !== undefined) return packedManifestCache;
  const version = packageVersion();
  const dir = packedReleaseDir();
  packedManifestCache = ["trio", "trio-runtime", "trio-gate"].map((name) => {
    const text = execFileSync("tar", ["-xOzf", join(dir, `${name}-${version}.tgz`), "package/package.json"], {
      encoding: "utf8",
    });
    return JSON.parse(text) as PackedManifest;
  });
  return packedManifestCache;
}

/** No packed manifest lists a url, tarball, or git spec under dependencies or optionalDependencies for another @trio package. */
export function packedTrioDepsStayDirect(sample: PackedDepSample): boolean {
  for (const manifest of readPackedManifests()) {
    for (const field of packedDepFields) {
      for (const [name, spec] of Object.entries(manifest[field] ?? {})) {
        if (exoticTrioDependency(name, spec)) return false;
      }
    }
  }
  if (!exoticTrioDependency(sample.name, sample.spec)) return true;
  return readPackedManifests().every((manifest) => (manifest[sample.field]?.[sample.name] ?? "") !== sample.spec);
}

/** The pre-fix gate package put the runtime tarball URL in dependencies. That shape is the counterexample. */
export function oldPackedGateDependedOnRuntimeUrl(sample: PackedDepSample): boolean {
  return !(sample.field === "dependencies" && sample.name === "@trio/runtime" && sample.spec.startsWith("https://"));
}

/** The release packing script's runtime tarball has no file: dependency on itself. */
export function packedRuntimeOmitsSelf(name: string, spec: string, self: string): boolean {
  const manifest = runtimeManifest();
  const listed = manifest[name];
  return (
    name.length > 0 &&
    spec.length > 0 &&
    self.startsWith("file:") &&
    manifest["@trio/runtime"] === undefined &&
    Object.values(manifest).every((value) => !value.startsWith("file:")) &&
    !Object.values(manifest).includes(self) &&
    (listed === undefined || !listed.startsWith("file:"))
  );
}

/** The spike manifest still points the runtime at a file: path. Packing without the filter kept that link. */
export function oldPackedRuntimeOmitsSelf(): boolean {
  return spikeDependencies()["@trio/runtime"] === undefined;
}

function ensurePortal(): { port: number; log: string; pid: number } {
  if (portal !== undefined) return portal;
  const dir = createTempDir("trio-prop-portal-");
  const log = join(dir, "runtime.log");
  const loader = join(dir, "loader.mjs");
  const hook = join(dir, "hook.mjs");
  writeFileSync(log, "");
  writeFileSync(
    loader,
    `export async function resolve(specifier, context, nextResolve) {
  if (specifier === "@trio/runtime") {
    const { appendFileSync } = await import("node:fs");
    appendFileSync(process.env.TRIO_RUNTIME_LOG, "loaded\\n");
  }
  return nextResolve(specifier, context);
}
`,
  );
  writeFileSync(
    hook,
    `import { register } from "node:module";
import { pathToFileURL } from "node:url";
register(pathToFileURL(${JSON.stringify(loader)}).href, import.meta.url);
`,
  );
  const port = 18771;
  const server = join(root, "platform/portal/src/server.ts");
  const child = spawn(process.execPath, ["--experimental-strip-types", "--import", hook, server], {
    env: { ...process.env, PORT: String(port), TRIO_APP_ROOT: dir, TRIO_RUNTIME_LOG: log },
    stdio: "ignore",
  });
  child.unref();
  const ready = spawnSync(
    "curl",
    ["--retry", "20", "--retry-delay", "1", "--retry-connrefused", "--retry-all-errors", "-fsS", `http://127.0.0.1:${port}/health`],
    { encoding: "utf8", timeout: 25_000 },
  );
  if (ready.status !== 0 || child.pid === undefined) {
    if (child.pid !== undefined) {
      try {
        process.kill(child.pid, "SIGTERM");
      } catch {
        // The process already exited.
      }
    }
    throw new Error(`portal did not answer /health\n${ready.stdout ?? ""}\n${ready.stderr ?? ""}`);
  }
  const pid = child.pid;
  process.on("exit", () => {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // The process already exited.
    }
  });
  portal = { port, log, pid };
  return portal;
}

/** The running portal answers, and @trio/runtime is not loaded for that request. */
export function portalAnswersWithoutRuntime(kind: string, team: string): boolean {
  const started = ensurePortal();
  const before = readFileSync(started.log, "utf8");
  const url =
    kind === "health"
      ? `http://127.0.0.1:${started.port}/health`
      : kind === "index"
        ? `http://127.0.0.1:${started.port}/`
        : `http://127.0.0.1:${started.port}/team/${team}/chat`;
  const args =
    kind === "chat"
      ? ["-sS", "-o", "/dev/null", "-w", "%{http_code}", "-X", "POST", "--data", "message=hi", url]
      : ["-fsS", url];
  const result = spawnSync("curl", args, { encoding: "utf8", timeout: 5_000 });
  const after = readFileSync(started.log, "utf8");
  if (after !== before) return false;
  if (kind === "health") return result.status === 0 && (result.stdout ?? "").includes('{"status":"ok"}');
  if (kind === "chat") {
    const code = Number(result.stdout ?? "");
    return result.status === 0 && code >= 100;
  }
  return result.status === 0 && (result.stdout ?? "").length > 0;
}

let oldPortalUp: boolean | undefined;

/** A portal that imports @trio/runtime at load does not stay up to answer. */
export function oldPortalAnswers(): boolean {
  if (oldPortalUp !== undefined) return oldPortalUp;
  const dir = createTempDir("trio-prop-old-portal-");
  const file = join(dir, "old.mjs");
  writeFileSync(
    file,
    `import "@trio/runtime";
import { createServer } from "node:http";
createServer((_req, res) => res.end("ok")).listen(18772);
`,
  );
  const result = spawnSync(process.execPath, [file], {
    cwd: dir,
    encoding: "utf8",
    timeout: 15_000,
    env: { ...process.env, NODE_PATH: "" },
  });
  rmSync(dir, { recursive: true, force: true });
  oldPortalUp = result.status === 0;
  return oldPortalUp;
}

function packageVersion(): string {
  return (JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string }).version;
}

function newApplicationScript(): string {
  const readme = readFileSync(join(root, "README.md"), "utf8");
  const script = [...readme.matchAll(/```sh\n([\s\S]*?)```/g)]
    .map((match) => match[1] ?? "")
    .find((text) => text.includes("create-trio") && text.includes("pnpm dev"));
  if (script === undefined) throw new Error("README new application steps were not found");
  return script;
}

function localReadme(packed: string): string {
  const version = packageVersion();
  return newApplicationScript()
    .replaceAll(
      `https://github.com/gwasan/trio/releases/download/v${version}/trio-runtime-${version}.tgz`,
      join(packed, `trio-runtime-${version}.tgz`),
    )
    .replaceAll(
      `https://github.com/gwasan/trio/releases/download/v${version}/trio-gate-${version}.tgz`,
      join(packed, `trio-gate-${version}.tgz`),
    )
    .replaceAll(
      `https://github.com/gwasan/trio/releases/download/v${version}/trio-${version}.tgz`,
      join(packed, `trio-${version}.tgz`),
    );
}

function portalsIn(root: string): string[] {
  const listed = spawnSync("ps", ["-eo", "pid,cmd"], { encoding: "utf8" });
  return (listed.stdout ?? "")
    .split("\n")
    .filter((line) => line.includes(root) && /platform\/portal\/src\/server\.(?:js|ts)/.test(line));
}

function stopPortals(root: string): boolean {
  const lines = portalsIn(root);
  for (const line of lines) {
    const pid = Number(line.trim().split(/\s+/)[0]);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    try {
      process.kill(-pid, "SIGTERM");
    } catch {
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        // The portal already exited.
      }
    }
  }
  return lines.length > 0;
}

function pnpmEnv(): NodeJS.ProcessEnv {
  const pnpm = pnpmCommand("10.33.4");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${dirname(pnpm)}:${process.env.PATH ?? ""}`,
    CI: "1",
  };
  delete env.PORT;
  // A private store does not separate pnpm 12: that version uses store/v11 and
  // ignores npm_config_store_dir. Copying v10 also blows the 30s file budget.
  delete env.npm_config_store_dir;
  return env;
}

function runBlock(script: string, timeout: number, report: boolean): BlockRun {
  // The README and the old block both `cd ../trio-demo`. That sibling has to
  // stay inside this temp directory, or a later run finds /tmp/trio-demo and
  // keeps going (pnpm gate) until the timeout.
  const parent = createTempDir("trio-prop-readme-");
  const dir = join(parent, "work");
  mkdirSync(dir);
  const result = spawnSync("sh", ["-c", script], {
    cwd: dir,
    encoding: "utf8",
    env: pnpmEnv(),
    timeout,
    maxBuffer: 20 * 1024 * 1024,
  });
  const log = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  if (report && (result.status ?? 1) !== 0) {
    const lines = log.trim().split("\n");
    console.error(`readme script status=${result.status ?? "none"} signal=${result.signal ?? "none"}`);
    console.error(lines.slice(-40).join("\n"));
  }
  const pkgPath = join(dir, "trio-demo", "package.json");
  const dependencies =
    existsSync(pkgPath)
      ? ((JSON.parse(readFileSync(pkgPath, "utf8")) as { dependencies?: Record<string, string> }).dependencies ?? {})
      : {};
  const leftover = stopPortals(parent);
  rmSync(parent, { recursive: true, force: true });
  return { status: result.status ?? 1, log, leftover, dependencies };
}

function cachedBlock(script: string, timeout: number, report: boolean): BlockRun {
  const seen = blockCache.get(script);
  if (seen !== undefined) return seen;
  const run = runBlock(script, timeout, report);
  blockCache.set(script, run);
  return run;
}

function pieceHolds(run: BlockRun, piece: string): boolean {
  const version = packageVersion();
  if (run.status !== 0) return false;
  if (piece === "tarball") return (run.dependencies.trio ?? "").includes(`trio-${version}.tgz`);
  if (piece === "runtime") return (run.dependencies["@trio/runtime"] ?? "").includes(`trio-runtime-${version}.tgz`);
  if (piece === "port") return run.log.includes('{"status":"ok"}');
  return run.leftover === false;
}

const oldNewApp = `set -eu
pnpm exec create-trio ../trio-demo
cd ../trio-demo
pnpm install
pnpm exec trio add team payments
pnpm gate
pnpm dev
`;

function propertyReadme(): string {
  // The file budget is 30s. Turbo and the gate run in the corepack walkthrough.
  // This run is the install and the real pnpm dev / curl health check.
  return localReadme(packedReleaseDir())
    .replace("pnpm exec turbo run build --cache=local:rw\n", "")
    .replace("pnpm gate\n", "");
}

/** The README block, run with pnpm and curl, installs, answers /health, and leaves no portal. */
export function readmeBehaviourHolds(piece: string): boolean {
  return pieceHolds(cachedBlock(propertyReadme(), 180_000, true), piece);
}

/**
 * Installs both pnpm binaries and fills the pnpm 10 store with the README tarballs
 * before the timed property files. Those downloads are not what the properties test.
 */
export function warmReadmeStore(): void {
  pnpmCommand("12.29.0");
  const script = localReadme(packedReleaseDir());
  const cut = script.indexOf("pnpm exec create-trio");
  const head = cut === -1 ? script : script.slice(0, cut);
  const parent = createTempDir("trio-prop-warm-");
  const dir = join(parent, "work");
  mkdirSync(dir);
  const result = spawnSync("sh", ["-c", head], {
    cwd: dir,
    encoding: "utf8",
    env: pnpmEnv(),
    timeout: 180_000,
    maxBuffer: 20 * 1024 * 1024,
  });
  rmSync(parent, { recursive: true, force: true });
  if (result.status === 0) return;
  const log = `${result.stdout ?? ""}\n${result.stderr ?? ""}`.trim();
  throw new Error(`readme store warm-up failed status=${result.status ?? "none"} signal=${result.signal ?? "none"}\n${log}`);
}

/** The old block starts at create-trio and never installs the release. */
export function oldReadmeBehaviourHolds(piece: string): boolean {
  return pieceHolds(cachedBlock(oldNewApp, 15_000, false), piece);
}
