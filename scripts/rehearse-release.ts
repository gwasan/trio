import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";

export const DOCKER = process.env.TRIO_DOCKER ?? "/workspace/trio-v052-work/bin/docker";
export const TEAMS = ["platform", "alpha", "beta", "architect", "delta"] as const;
export const PASSWORDS: Record<string, string> = Object.fromEntries(TEAMS.map((team) => [team, team + "-rehearsal-pass"]));

export function docker(args: readonly string[], input?: string): { ok: boolean; out: string } {
  const result = spawnSync(DOCKER, [...args], { encoding: "utf8", input, maxBuffer: 64 * 1024 * 1024 });
  return { ok: result.status === 0, out: String(result.stdout ?? "") + String(result.stderr ?? "") };
}

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

export function packFiles(packDir: string): string[] {
  return readdirSync(packDir).filter((name) => /^trio(-runtime|-gate)?-[0-9][^/]*\.tgz$/.test(name)).sort();
}

export function rehearsalKey(root: string, packDir: string): string {
  const hash = createHash("sha256");
  hash.update("recipe-6\n");
  hash.update(readFileSync(join(root, "pnpm-lock.yaml")));
  for (const name of packFiles(packDir)) hash.update(name + ":" + sha256File(join(packDir, name)));
  return hash.digest("hex").slice(0, 16);
}

export function ensureRehearsalImage(root: string, packDir: string, scratch: string): { image: string; reused: boolean; key: string } {
  const key = rehearsalKey(root, packDir);
  const image = "trio-release-rehearsal:" + key;
  if (docker(["image", "inspect", image]).ok) return { image, reused: true, key };
  const context = join(scratch, "image-" + key);
  rmSync(context, { recursive: true, force: true });
  mkdirSync(join(context, "packs"), { recursive: true });
  mkdirSync(join(context, "node_modules"), { recursive: true });
  for (const name of packFiles(packDir)) cpSync(join(packDir, name), join(context, "packs", name));
  const copied = spawnSync("tar", ["-cf", "-", "--exclude=./.cache", "--exclude=./.trio-chat-*", "-C", join(root, "node_modules"), "."], { maxBuffer: 1024 * 1024 * 1024 });
  if (copied.status !== 0) throw new Error("Fix: could not copy node_modules for the rehearsal image.");
  const unpacked = spawnSync("tar", ["-xf", "-", "-C", join(context, "node_modules")], { input: copied.stdout, maxBuffer: 1024 * 1024 * 1024 });
  if (unpacked.status !== 0) throw new Error("Fix: could not unpack node_modules for the rehearsal image.");
  const pnpmHome = process.env.COREPACK_HOME ?? join(homedir(), ".cache", "node", "corepack");
  const pnpmSource = join(pnpmHome, "v1", "pnpm", "10.33.4");
  if (!existsSync(pnpmSource)) throw new Error("Fix: pnpm 10.33.4 is not in the corepack cache at " + pnpmSource + ". Run corepack prepare pnpm@10.33.4 first.");
  cpSync(pnpmSource, join(context, "pnpm"), { recursive: true, dereference: true });
  const main = packFiles(packDir).find((name) => /^trio-[0-9]/.test(name));
  if (main === undefined) throw new Error("Fix: the pack folder has no trio-<version>.tgz.");
  writeFileSync(join(context, "gh"), GH_STUB);
  writeFileSync(
    join(context, "Dockerfile"),
    [
      "FROM node:22-bookworm",
      "COPY packs /packs",
      "RUN mkdir -p /opt/trio-release && tar -xzf /packs/" + main + " -C /opt/trio-release --strip-components=1",
      "COPY node_modules /opt/trio-release/node_modules",
      "COPY gh /usr/local/bin/gh",
      "COPY pnpm /opt/pnpm",
      "RUN ln -s /opt/pnpm/bin/pnpm.cjs /usr/local/bin/pnpm && ln -s /opt/trio-release/node_modules/.bin/turbo /usr/local/bin/turbo",
      "RUN chmod 0755 /usr/local/bin/gh && git config --system user.name rehearsal && git config --system user.email rehearsal@example.invalid && git config --system --add safe.directory '*' && chmod -R a+rwX /repos 2>/dev/null || true",
      "LABEL trio.rehearsal.key=" + key,
      "",
    ].join("\n"),
  );
  const built = docker(["build", "-t", image, context]);
  if (!built.ok) throw new Error("Fix: the rehearsal image did not build.\n" + built.out);
  rmSync(context, { recursive: true, force: true });
  return { image, reused: false, key };
}

const GH_STUB = [
  "#!/bin/sh",
  "log=/var/lib/trio/gh-stub.log",
  "echo \"$@\" >> \"$log\"",
  "case \"$1 $2\" in",
  "  \"issue create\") echo \"https://github.com/example/web/issues/1\" ;;",
  "  \"issue list\") echo \"[]\" ;;",
  "  \"pr create\") echo \"https://github.com/example/web/pull/1\" ;;",
  "  \"pr list\") echo \"[]\" ;;",
  "  \"auth git-credential\") printf 'username=x-access-token\\npassword=rehearsal\\n' ;;",
  "  *) exit 0 ;;",
  "esac",
  "",
].join("\n");

function teamYaml(paths: readonly string[]): string {
  return ["targetRepos:", "  - name: web", "    repo: example/web", "    defaultBranch: main", "    path: products/web", "    ownedPaths:", ...paths.map((p) => "      - \"" + p + "\""), ""].join("\n");
}

function write(root: string, rel: string, text: string): void {
  const path = join(root, rel);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
}

export function writeGenericConfig(root: string): void {
  write(root, "trio.config.yaml", JSON.stringify({
    defaultOwner: "delta",
    products: [
      { name: "web", repo: "example/web", defaultBranch: "main", role: "frontend", stack: "nextjs", path: "products/web", contexts: ["alpha", "beta"] },
      { name: "api", repo: "example/api", defaultBranch: "main", role: "backend", stack: "nestjs", path: "products/api" },
    ],
  }));
  write(root, "config/teams/platform/team.yaml", teamYaml(["apps/web/app/page.tsx", "apps/web/app/layout.tsx", "apps/web/app/context-nav.tsx", "apps/web/app/globals.css"]));
  write(root, "config/teams/alpha/team.yaml", teamYaml(["apps/web/app/alpha/**", "apps/web/tests/alpha/**", "apps/api/src/alpha/**"]));
  write(root, "config/teams/beta/team.yaml", teamYaml(["apps/web/app/beta/**", "apps/web/tests/beta/**", "apps/api/src/beta/**"]));
  write(root, "config/teams/architect/team.yaml", teamYaml(["packages/api-contract/**"]));
  write(root, "config/teams/delta/team.yaml", teamYaml(["docs/architecture/**"]));
  write(root, "passwords.json", JSON.stringify(PASSWORDS));
}

export function makeReadOnly(root: string): void {
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        chmodSync(full, 0o555);
      } else chmodSync(full, 0o444);
    }
  };
  walk(root);
  chmodSync(root, 0o555);
}

export function makeWritable(root: string): void {
  try { chmodSync(root, 0o755); } catch { return; }
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const full = join(root, entry.name);
    if (entry.isDirectory()) makeWritable(full);
    else chmodSync(full, 0o644);
  }
}

export type Rehearsal = {
  readonly image: string;
  readonly container: string;
  readonly base: string;
  readonly work: string;
  readonly config: string;
  readonly data: string;
  stop(): void;
};

function git(args: readonly string[], cwd: string): void {
  const result = spawnSync("git", [...args], { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "rehearsal", GIT_AUTHOR_EMAIL: "rehearsal@example.invalid", GIT_COMMITTER_NAME: "rehearsal", GIT_COMMITTER_EMAIL: "rehearsal@example.invalid" } });
  if (result.status !== 0) throw new Error("Fix: git " + args.join(" ") + " failed: " + String(result.stderr ?? ""));
}

function writeSeedFile(seed: string, file: string, content: string): void {
  mkdirSync(dirname(join(seed, file)), { recursive: true });
  writeFileSync(join(seed, file), content);
}

function seedTurborepo(seed: string, name: string, stack: "nextjs" | "nestjs"): void {
  const app = stack === "nextjs" ? "web" : "api";
  const shared = { "@repo/typescript-config": "workspace:*", "@repo/eslint-config": "workspace:*" };
  const rootScripts = { build: "turbo run build", lint: "turbo run lint", typecheck: "turbo run typecheck", test: "turbo run test", start: "node server.js" };
  writeSeedFile(seed, "package.json", JSON.stringify({ name, private: true, packageManager: "pnpm@10.33.4", scripts: rootScripts, devDependencies: { turbo: "2.11.16" } }, null, 2) + "\n");
  writeSeedFile(seed, "pnpm-workspace.yaml", "packages:\n  - apps/*\n  - packages/*\n");
  writeSeedFile(seed, "turbo.json", JSON.stringify({ $schema: "https://turbo.build/schema.json", tasks: { build: { dependsOn: ["^build"], outputs: ["dist/**"] }, lint: {}, typecheck: { dependsOn: ["^typecheck"] }, test: { dependsOn: ["^test"] } } }, null, 2) + "\n");
  const taskScripts = { build: "node -e 'process.exit(0)'", lint: "node -e 'process.exit(0)'", typecheck: "node -e 'process.exit(0)'", test: "node --test" };
  writeSeedFile(seed, "apps/" + app + "/package.json", JSON.stringify({ name: app, private: true, scripts: taskScripts, devDependencies: shared }, null, 2) + "\n");
  writeSeedFile(seed, "apps/" + app + "/tsconfig.json", JSON.stringify({ extends: "@repo/typescript-config/base.json" }, null, 2) + "\n");
  writeSeedFile(seed, "apps/" + app + "/eslint.config.mjs", 'import config from "@repo/eslint-config";\nexport default config;\n');
  if (stack === "nextjs") writeSeedFile(seed, "apps/web/next.config.mjs", "export default {};\n");
  if (stack === "nextjs") writeSeedFile(seed, "apps/web/app/page.tsx", "export default function Page() {\n  return <main>Shell</main>;\n}\n");
  else writeSeedFile(seed, "apps/api/src/main.ts", "export const api = true;\n");
  writeSeedFile(seed, "apps/" + app + "/tests/seed.test.js", "const assert = require('node:assert/strict');\nconst { test } = require('node:test');\ntest('seed', () => { assert.equal(1, 1); });\n");
  for (const pkg of ["typescript-config", "eslint-config"]) {
    writeSeedFile(seed, "packages/" + pkg + "/package.json", JSON.stringify({ name: "@repo/" + pkg, private: true, version: "0.0.0" }, null, 2) + "\n");
  }
  writeSeedFile(seed, "packages/typescript-config/base.json", JSON.stringify({ compilerOptions: { strict: true } }, null, 2) + "\n");
  writeSeedFile(seed, "packages/eslint-config/index.js", "module.exports = [];\n");
  if (stack === "nestjs") {
    writeSeedFile(seed, "packages/api-contract/package.json", JSON.stringify({ name: "@repo/api-contract", private: true, version: "0.0.0", devDependencies: shared }, null, 2) + "\n");
    writeSeedFile(seed, "packages/api-contract/tsconfig.json", JSON.stringify({ extends: "@repo/typescript-config/base.json" }, null, 2) + "\n");
    writeSeedFile(seed, "packages/api-contract/eslint.config.mjs", 'import config from "@repo/eslint-config";\nexport default config;\n');
    writeSeedFile(seed, "packages/api-contract/openapi.json", JSON.stringify({ openapi: "3.1.0", info: { title: "api", version: "0.0.0" }, paths: {} }, null, 2) + "\n");
  }
  writeSeedFile(seed, "server.js", "const { createServer } = require('node:http');\ncreateServer((req, res) => {\n  res.writeHead(200, { 'content-type': req.url === '/health' ? 'application/json' : 'text/plain' });\n  res.end(req.url === '/health' ? JSON.stringify({ status: 'ok' }) : 'ok');\n}).listen(Number(process.env.PORT || 3000), '0.0.0.0');\n");
  writeSeedFile(seed, ".gitignore", ".turbo/\nnode_modules/\n");
  writeSeedFile(seed, "README.md", "# " + name + "\n");
  writeSeedFile(seed, "Dockerfile", "FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nRUN npx turbo prune " + app + " --docker\nUSER node\nHEALTHCHECK CMD node -e 'process.exit(0)'\nCMD [\"npm\", \"test\"]\n");
  const lock = spawnSync("pnpm", ["install", "--lockfile-only", "--ignore-scripts", "--offline"], { cwd: seed, encoding: "utf8", env: { ...process.env, COREPACK_ENABLE_DOWNLOAD_PROMPT: "0" } });
  if (lock.status !== 0) throw new Error("Fix: could not write pnpm-lock.yaml for the throwaway " + name + " repo.\n" + String(lock.stdout ?? "") + String(lock.stderr ?? ""));
  rmSync(join(seed, "node_modules"), { recursive: true, force: true });
}

export function createThrowawayRepos(dir: string): void {
  for (const name of ["web", "api"]) {
    const seed = join(dir, "seed-" + name);
    mkdirSync(seed, { recursive: true });
    seedTurborepo(seed, name, name === "web" ? "nextjs" : "nestjs");
    git(["init", "-q", "-b", "main"], seed);
    git(["add", "-A"], seed);
    git(["commit", "-q", "-m", "seed"], seed);
    mkdirSync(join(dir, "example"), { recursive: true });
    git(["clone", "-q", "--bare", seed, join(dir, "example", name + ".git")], dir);
    spawnSync("git", ["-C", join(dir, "example", name + ".git"), "config", "http.receivepack", "true"]);
  }
  chmodRecursiveWritable(dir);
}

function chmodRecursiveWritable(dir: string): void {
  spawnSync("chmod", ["-R", "a+rwX", dir]);
}

export async function startRehearsal(root: string, packDir: string, options: { readonly scratch?: string } = {}): Promise<Rehearsal> {
  const scratch = options.scratch ?? "/workspace/trio-v052-work/tmp";
  mkdirSync(scratch, { recursive: true });
  const work = mkdtempSync(join(scratch, "rehearsal-"));
  const built = ensureRehearsalImage(root, packDir, scratch);
  const config = join(work, "config");
  const data = join(work, "data");
  const repos = join(work, "repos");
  mkdirSync(config, { recursive: true });
  mkdirSync(data, { recursive: true });
  mkdirSync(repos, { recursive: true });
  writeGenericConfig(config);
  createThrowawayRepos(repos);
  chmodRecursiveWritable(data);
  chmodRecursiveWritable(config);
  const container = "trio-release-rehearsal-" + work.split("-").at(-1);
  const run = docker([
    "run", "-d", "--memory", "3g", "--name", container,
    "-p", "127.0.0.1::8080",
    "-v", config + ":/opt/trio:ro",
    "-v", data + ":/var/lib/trio",
    "-v", repos + ":/repos",
    "-e", "TRIO_APP_ROOT=/opt/trio",
    "-e", "TRIO_DATA_DIR=/var/lib/trio",
    "-e", "TRIO_DELIVERY_MODE=github",
    "-e", "GITHUB_TOKEN=rehearsal-throwaway",
    "-e", "TRIO_TEAM_PASSWORDS_FILE=/opt/trio/passwords.json",
    "-e", "TRIO_TEAMS=" + TEAMS.join(","),
    "-e", "GIT_CONFIG_COUNT=1",
    "-e", "GIT_CONFIG_KEY_0=url.file:///repos/.insteadOf",
    "-e", "GIT_CONFIG_VALUE_0=https://github.com/",
    "-e", "TRIO_PROVIDER=openai-compatible",
    "--add-host", "host.docker.internal:host-gateway",
    "-e", "TRIO_BASE_URL=" + (process.env.TRIO_REHEARSAL_MODEL_URL ?? "http://127.0.0.1:9/v1"),
    "-e", "TRIO_MODEL=stub",
    "-e", "TRIO_API_KEY=stub",
    "-e", "HOME=/tmp",
    built.image,
    "node", "/opt/trio-release/dist/platform/portal/src/server.js",
  ]);
  if (!run.ok) throw new Error("Fix: the rehearsal container did not start.\n" + run.out);
  const port = docker(["port", container, "8080/tcp"]).out.trim().split(":").at(-1) ?? "";
  const base = "http://127.0.0.1:" + port;
  for (let i = 0; i < 60; i += 1) {
    try {
      const response = await fetch(base + "/health");
      if (response.ok) break;
    } catch {
      await new Promise((done) => setTimeout(done, 500));
    }
  }
  return {
    image: built.image,
    container,
    base,
    work,
    config,
    data,
    stop() {
      docker(["rm", "-f", container]);
    },
  };
}

if (process.argv[1] !== undefined && resolve(process.argv[1]).endsWith("rehearse-release.ts")) {
  const root = process.cwd();
  const packDir = resolve(process.argv[2] ?? "release");
  const rehearsal = await startRehearsal(root, packDir);
  const health = await fetch(rehearsal.base + "/health").then(async (response) => String(response.status) + " " + (await response.text())).catch((error: unknown) => String(error));
  console.log(JSON.stringify({ image: rehearsal.image, container: rehearsal.container, base: rehearsal.base, health }));
  if (!process.argv.includes("--keep")) {
    rehearsal.stop();
    makeWritable(rehearsal.config);
    rmSync(rehearsal.work, { recursive: true, force: true });
  }
}
