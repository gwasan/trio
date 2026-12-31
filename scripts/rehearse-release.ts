import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import { generateWorkspaceProducts } from "../platform/workspace/src/generate-products.ts";
import { installRehearsalExitCleanup, keptRehearsalImages, listRehearsalImages, refuseIfRootFull, rememberReplacedImages, trackThrowawayContainer, writeCurrentImage } from "./rehearsal-cleanup.ts";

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
  hash.update("recipe-8-portal-pnpm\n");
  hash.update(readFileSync(join(root, "pnpm-lock.yaml")));
  for (const name of packFiles(packDir)) hash.update(name + ":" + sha256File(join(packDir, name)));
  return hash.digest("hex").slice(0, 16);
}

export function ensureRehearsalImage(root: string, packDir: string, scratch: string): { image: string; reused: boolean; key: string } {
  const key = rehearsalKey(root, packDir);
  const image = "trio-release-rehearsal:" + key;
  if (docker(["image", "inspect", image]).ok) {
    writeCurrentImage(scratch, image);
    return { image, reused: true, key };
  }
  refuseIfRootFull();
  const context = join(scratch, "image-" + key);
  rmSync(context, { recursive: true, force: true });
  mkdirSync(join(context, "tgz"), { recursive: true });
  for (const name of packFiles(packDir)) cpSync(join(packDir, name), join(context, "tgz", name));
  const main = packFiles(packDir).find((name) => /^trio-[0-9]/.test(name));
  if (main === undefined) throw new Error("Fix: the pack folder has no trio-<version>.tgz.");
  const extracted = spawnSync("tar", ["-xzOf", join(packDir, main), "package/template/app/deploy/portal.Dockerfile"], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  if (extracted.status !== 0) throw new Error("Fix: the packed release has no template/app/deploy/portal.Dockerfile.");
  writeFileSync(join(context, "package.json"), JSON.stringify({ private: true, dependencies: { trio: "file:tgz/" + main } }, null, 2) + "\n");
  writeFileSync(join(context, "gh"), GH_STUB);
  const portal = String(extracted.stdout).trimEnd().split("\n");
  const cmdIndex = portal.findIndex((line) => line.startsWith("CMD "));
  const tail = [
    "COPY gh /usr/local/bin/gh",
    "RUN corepack enable && corepack prepare pnpm@10.33.4 --activate",
    "RUN chmod 0755 /usr/local/bin/gh && git config --system user.name rehearsal && git config --system user.email rehearsal@example.invalid && git config --system --add safe.directory '*'",
    "ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright",
    'RUN node "$(ls -d /app/node_modules/playwright/cli.js /app/node_modules/.pnpm/playwright@*/node_modules/playwright/cli.js /app/node_modules/trio/node_modules/playwright/cli.js 2>/dev/null | head -1)" install --with-deps chromium && chmod -R a+rX /ms-playwright',
    "LABEL trio.rehearsal.key=" + key,
  ];
  const lines = cmdIndex === -1 ? [...portal, ...tail] : [...portal.slice(0, cmdIndex), ...tail, ...portal.slice(cmdIndex)];
  writeFileSync(join(context, "Dockerfile"), lines.join("\n") + "\n");
  const built = docker(["build", "--memory", "3g", "-t", image, context]);
  if (!built.ok) throw new Error("Fix: the rehearsal image did not build.\n" + built.out);
  rmSync(context, { recursive: true, force: true });
  const keep = keptRehearsalImages();
  rememberReplacedImages(listRehearsalImages(DOCKER).filter((name) => name !== image), image, keep);
  writeCurrentImage(scratch, image);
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
  return [
    "targetRepos:",
    "  - name: web",
    "    repo: example/web",
    "    defaultBranch: main",
    "    path: products/web",
    "    ownedPaths:",
    ...paths.map((p) => "      - \"" + p + "\""),
    "  - name: api",
    "    repo: example/api",
    "    defaultBranch: main",
    "    path: products/api",
    "",
  ].join("\n");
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

export function createThrowawayRepos(dir: string, configRoot?: string): void {
  const source = mkdtempSync(join(dir, "starter-"));
  writeGenericConfig(source);
  generateWorkspaceProducts(source);
  for (const name of ["web", "api"]) {
    const seed = join(source, "products", name);
    git(["init", "-q", "-b", "main"], seed);
    git(["add", "-A"], seed);
    git(["commit", "-q", "-m", "starter"], seed);
    mkdirSync(join(dir, "example"), { recursive: true });
    git(["clone", "-q", "--bare", seed, join(dir, "example", name + ".git")], dir);
    spawnSync("git", ["-C", join(dir, "example", name + ".git"), "config", "http.receivepack", "true"]);
  }
  void configRoot;
  rmSync(source, { recursive: true, force: true });
  chmodRecursiveWritable(dir);
}

function chmodRecursiveWritable(dir: string): void {
  spawnSync("chmod", ["-R", "a+rwX", dir]);
}

export async function startRehearsal(root: string, packDir: string, options: { readonly scratch?: string } = {}): Promise<Rehearsal> {
  installRehearsalExitCleanup(DOCKER);
  refuseIfRootFull();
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
  for (const team of TEAMS) {
    const checkout = join(data, "teams", team, "checkout", "example__web");
    mkdirSync(join(checkout, ".."), { recursive: true });
    git(["clone", "-q", join(repos, "example", "web.git"), checkout], data);
    git(["remote", "set-url", "origin", "https://github.com/example/web.git"], checkout);
  }
  chmodRecursiveWritable(data);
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
    "-e", "TRIO_BUILDER_DRIVER=tool-loop",
    "-e", "TRIO_API_KEY=stub",
    "-e", "HOME=/tmp",
    built.image,
    "node", "/app/node_modules/trio/dist/platform/portal/src/server.js",
  ]);
  if (!run.ok) throw new Error("Fix: the rehearsal container did not start.\n" + run.out);
  trackThrowawayContainer(container);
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
