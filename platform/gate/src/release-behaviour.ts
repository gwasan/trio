import { spawn, spawnSync, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { allowBuildsYaml, supportedPnpm } from "../../../packages/cli/src/git-build.ts";
import { publishedRuntimeDependencies } from "./runtime-pack.ts";
import { repoRoot } from "./repo-root.ts";
import { createTempDir } from "./temp-dir.ts";

const root = repoRoot(import.meta.url);

const prepareCache = new Map<string, boolean>();
const packCache = new Map<string, Record<string, string>>();
const blockCache = new Map<string, BlockRun>();

let bareRepo: string | undefined;
let portal: { port: number; log: string; pid: number } | undefined;
let workspaceOk: boolean | undefined;

type BlockRun = { readonly status: number; readonly log: string; readonly leftover: boolean };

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

function packedManifest(dependencies: Record<string, string>): Record<string, string> {
  const key = JSON.stringify(dependencies);
  const seen = packCache.get(key);
  if (seen !== undefined) return seen;
  const dir = createTempDir("trio-prop-pack-");
  const dest = join(dir, "out");
  mkdirSync(dest);
  writeFileSync(
    join(dir, "package.json"),
    `${JSON.stringify({ name: "@trio/runtime", version: "0.0.0", dependencies })}\n`,
  );
  const result = spawnSync(pnpmCommand("10.33.4"), ["pack", "--dir", dir, "--pack-destination", dest], {
    encoding: "utf8",
    timeout: 30_000,
  });
  if (result.status !== 0) throw new Error(`${result.stdout ?? ""}\n${result.stderr ?? ""}`);
  const tarball = readdirSync(dest).find((name) => name.endsWith(".tgz"));
  if (tarball === undefined) throw new Error("pnpm pack produced no tarball");
  const text = execFileSync("tar", ["-xOzf", join(dest, tarball), "package/package.json"], { encoding: "utf8" });
  const manifest = (JSON.parse(text) as { dependencies?: Record<string, string> }).dependencies ?? {};
  rmSync(dir, { recursive: true, force: true });
  packCache.set(key, manifest);
  return manifest;
}

/** The packed runtime manifest keeps the registry spec and drops the self file: link. */
export function packedRuntimeOmitsSelf(name: string, spec: string, self: string): boolean {
  const spike = spikeDependencies();
  const filtered = publishedRuntimeDependencies({ ...spike, "@trio/runtime": self, [name]: spec });
  const manifest = packedManifest(filtered);
  return (
    spec.length > 0 &&
    manifest["@trio/runtime"] === undefined &&
    manifest[name] === spec &&
    Object.values(manifest).every((value) => !value.startsWith("file:"))
  );
}

/** Copying the spike dependency map into the tarball keeps the self link. */
export function oldPackedRuntimeOmitsSelf(): boolean {
  const manifest = packedManifest(spikeDependencies());
  return manifest["@trio/runtime"] === undefined;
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

function readmeWorkspace(): string {
  const yaml = newApplicationScript().match(/cat > pnpm-workspace.yaml << 'EOF'\n([\s\S]*?)EOF/)?.[1];
  if (yaml === undefined) throw new Error("README workspace yaml was not found");
  return yaml;
}

function installWorkspace(version: "10.33.4" | "12.29.0", yaml: string): boolean {
  const dir = createTempDir("trio-prop-yaml-");
  writeFileSync(join(dir, "pnpm-workspace.yaml"), yaml);
  writeFileSync(join(dir, "package.json"), `${JSON.stringify({ name: "app", private: true, dependencies: { yaml: "2.8.1" } })}\n`);
  const result = spawnSync(pnpmCommand(version), ["install", "--dir", dir], { encoding: "utf8", timeout: 60_000 });
  const ok = result.status === 0 && existsSync(join(dir, "node_modules/yaml/package.json"));
  rmSync(dir, { recursive: true, force: true });
  return ok;
}

function workspaceResolves(): boolean {
  if (workspaceOk !== undefined) return workspaceOk;
  const yaml = readmeWorkspace();
  workspaceOk = installWorkspace("10.33.4", yaml) && installWorkspace("12.29.0", yaml);
  return workspaceOk;
}

function runBlock(script: string): BlockRun {
  const dir = createTempDir("trio-prop-readme-");
  const bin = join(dir, "bin");
  const log = join(dir, "log");
  const sleepFile = join(dir, "sleep");
  mkdirSync(bin);
  writeFileSync(log, "");
  writeFileSync(sleepFile, "");
  writeFileSync(
    join(bin, "pnpm"),
    `#!/bin/sh
printf '%s\\n' "$*" >> "$TRIO_STUB_LOG"
if [ "$1" = "dev" ]; then
  printf 'PORT=%s\\n' "\${PORT-}" >> "$TRIO_STUB_LOG"
  sleep 60 >/dev/null 2>&1 &
  echo $! >> "$TRIO_STUB_SLEEP"
  exec true
fi
if [ "$1" = "exec" ] && [ "$2" = "create-trio" ]; then
  mkdir -p -- "$3"
fi
exit 0
`,
  );
  writeFileSync(
    join(bin, "curl"),
    `#!/bin/sh
i=0
while [ ! -s "$TRIO_STUB_SLEEP" ] && [ "$i" -lt 50 ]; do
  i=$((i + 1))
  sleep 0.05
done
printf '%s\\n' "curl $*" >> "$TRIO_STUB_LOG"
exit 0
`,
  );
  execFileSync("chmod", ["755", join(bin, "pnpm"), join(bin, "curl")]);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    TRIO_STUB_LOG: log,
    TRIO_STUB_SLEEP: sleepFile,
  };
  delete env.PORT;
  const result = spawnSync("sh", ["-c", script], { cwd: dir, encoding: "utf8", env, timeout: 20_000 });
  const text = readFileSync(log, "utf8");
  const pid = Number(readFileSync(sleepFile, "utf8").trim().split("\n").filter((line) => line !== "").at(-1));
  let leftover = false;
  if (Number.isInteger(pid) && pid > 0) {
    try {
      process.kill(pid, 0);
      leftover = true;
      process.kill(pid, "SIGTERM");
    } catch {
      leftover = false;
    }
  }
  rmSync(dir, { recursive: true, force: true });
  return { status: result.status ?? 1, log: text, leftover };
}

function cachedBlock(script: string): BlockRun {
  const seen = blockCache.get(script);
  if (seen !== undefined) return seen;
  const run = runBlock(script);
  blockCache.set(script, run);
  return run;
}

function mutate(script: string, piece: string): string {
  const version = packageVersion();
  if (piece === "tarball") return script.replaceAll(`trio-${version}.tgz`, "missing.tgz");
  if (piece === "runtime") return script.replaceAll(`trio-runtime-${version}.tgz`, "runtime-missing.tgz");
  if (piece === "port") return script.replace("export PORT=", "PORT=");
  return script.replace('kill -- -"$pid"', 'kill "$pid"');
}

function pieceHolds(run: BlockRun, piece: string): boolean {
  const version = packageVersion();
  if (run.status !== 0) return false;
  if (piece === "tarball") {
    const addAt = run.log.indexOf(`trio-${version}.tgz`);
    return addAt >= 0 && addAt < run.log.indexOf("create-trio");
  }
  if (piece === "runtime") return run.log.includes(`trio-runtime-${version}.tgz`);
  if (piece === "port") return run.log.includes("PORT=18080");
  return run.leftover === false;
}

const oldNewApp = `pnpm exec create-trio ../trio-demo
cd ../trio-demo
pnpm install
pnpm exec trio add team payments
pnpm gate
pnpm dev
`;

/** The README block installs, exports PORT, and kills the portal process group. */
export function readmeBehaviourHolds(piece: string): boolean {
  const script = newApplicationScript();
  return pieceHolds(cachedBlock(script), piece) && !pieceHolds(cachedBlock(mutate(script, piece)), piece) && workspaceResolves();
}

/** The old block starts at create-trio and never installs the release. */
export function oldReadmeBehaviourHolds(piece: string): boolean {
  return pieceHolds(cachedBlock(oldNewApp), piece);
}
