import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { pathToFileURL } from "node:url";

import { checkoutPath } from "../platform/workspace/src/config.ts";
import { captureDeliveryProof } from "../platform/workspace/src/delivery-proof.ts";
import { draftEngineeringBrief } from "../platform/workspace/src/planning.ts";
import { indexRepository } from "../platform/workspace/src/repo-index.ts";
import { mergePullRequest, runEngineer, runQualityAssurance } from "../platform/workspace/src/delivery.ts";
import type { ModelProvider } from "../platform/model-provider/src/index.ts";
import { command, fixtureDir } from "./replay-builder.ts";

const releaseRun = "/workspace/trio-v052-work/e2e-single/final-run";

function releaseImage(): string {
  if (process.env.TRIO_RELEASE_IMAGE) return process.env.TRIO_RELEASE_IMAGE;
  const current = "/workspace/trio-v052-work/e2e-single/rehearsal-scratch/trio-rehearsal-current-image.txt";
  if (existsSync(current)) return readFileSync(current, "utf8").trim();
  throw new Error("Fix: set TRIO_RELEASE_IMAGE to the release image the real run uses.");
}

function runInsideReleaseImage(): never {
  const baseline = resolve(process.argv[2] ?? process.env.TRIO_REPLAY_BASELINE ?? "");
  if (!process.argv[2] && !process.env.TRIO_REPLAY_BASELINE) throw new Error("Usage: rehearse-scripted-builder.ts <prepared-baseline> [evidence-directory]");
  const evidence = resolve(process.argv[3] ?? process.env.TRIO_SCRIPTED_EVIDENCE ?? mkdtempSync(join(process.env.TMPDIR || tmpdir(), "trio-scripted-evidence-")));
  mkdirSync(evidence, { recursive: true });
  const data = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "trio-scripted-data-"));
  const trio = resolve(fileURLToPath(new URL("..", import.meta.url)));
  const dockerBin = process.env.TRIO_DOCKER ?? "docker";
  const image = releaseImage();
  const token = spawnSync("/usr/local/bin/gh", ["auth", "token"], { encoding: "utf8" });
  const githubToken = token.status === 0 && token.stdout.trim() !== "" ? token.stdout.trim() : "rehearsal-throwaway";
  const env: Record<string, string> = {
    TRIO_APP_ROOT: "/opt/trio", TRIO_DATA_DIR: "/var/lib/trio", TRIO_DELIVERY_MODE: "github",
    TRIO_TEAM_PASSWORDS_FILE: "/opt/trio/passwords.json", TRIO_TEAMS: "truecontact",
    TRIO_PROVIDER: "bedrock", TRIO_MODEL: "qwen.qwen3-coder-480b-a35b-v1:0", TRIO_BUILDER_DRIVER: "opencode",
    AWS_REGION: "ap-southeast-2", AWS_DEFAULT_REGION: "ap-southeast-2", AWS_PROFILE: "gday",
    AWS_EC2_METADATA_DISABLED: "true", HOME: "/tmp", NODE_OPTIONS: "--max-old-space-size=1536",
    VITEST_MAX_WORKERS: "2", VITEST_MAX_THREADS: "2", VITEST_MAX_FORKS: "2", UV_THREADPOOL_SIZE: "2",
    npm_config_workspace_concurrency: "2", COREPACK_ENABLE_DOWNLOAD_PROMPT: "0", TURBO_CONCURRENCY: "2",
    GIT_TERMINAL_PROMPT: "0",
    GITHUB_TOKEN: githubToken, GH_TOKEN: githubToken,
    TRIO_INSIDE_RELEASE_IMAGE: "1",
    ...(process.env.TRIO_SCRIPTED_LIFECYCLE ? { TRIO_SCRIPTED_LIFECYCLE: process.env.TRIO_SCRIPTED_LIFECYCLE } : {}),
    ...(process.env.TRIO_SCRIPTED_SCENARIOS ? { TRIO_SCRIPTED_SCENARIOS: process.env.TRIO_SCRIPTED_SCENARIOS } : {}),
    TRIO_RELEASE_IMAGE: image,
    TMPDIR: "/tmp",
  };
  const args = [
    "run", "--rm", "--memory", "3g", "--cpuset-cpus", "0-1",
    "-v", releaseRun + "/config:/opt/trio:ro",
    "-v", data + ":/var/lib/trio",
    "-v", "/home/box/.aws:/tmp/.aws:ro",
    "-v", "/usr/local/bin/gh:/usr/local/bin/gh:ro",
    "-v", trio + ":" + trio + ":ro",
    "-v", baseline + ":" + baseline + ":ro",
    "-v", evidence + ":" + evidence,
  ];
  for (const [key, value] of Object.entries(env)) args.push("-e", key + "=" + value);
  args.push("--entrypoint", "node", image, "--experimental-strip-types", join(trio, "scripts/rehearse-scripted-builder.ts"), baseline, evidence);
  console.log("Running the scripted builder rehearsal inside " + image);
  const result = spawnSync(dockerBin, args, { stdio: "inherit" });
  rmSync(data, { recursive: true, force: true });
  process.exit(result.status ?? 1);
}

if (process.env.TRIO_RELEASE_IMAGE && (process.env.TRIO_INSIDE_RELEASE_IMAGE !== "1" || !existsSync("/.dockerenv"))) runInsideReleaseImage();

if (process.argv.includes("--lifecycle") || process.env.TRIO_SCRIPTED_LIFECYCLE === "1") {
  const { spawnSync } = await import("node:child_process");
  const positional = process.argv.slice(2).filter((arg) => arg !== "--lifecycle");
  const baseline = positional[0] ?? process.env.TRIO_REPLAY_BASELINE ?? "";
  const evidence = positional[1] ?? "";
  const script = new URL("./rehearse-scripted-lifecycle.ts", import.meta.url);
  const result = spawnSync(process.execPath, ["--experimental-strip-types", script.pathname, baseline, evidence], { stdio: "inherit", env: process.env });
  process.exit(result.status ?? 1);
}

const baselineArg = process.argv[2] ?? process.env.TRIO_REPLAY_BASELINE;
if (!baselineArg) throw new Error("Usage: rehearse-scripted-builder.ts <prepared-baseline> [evidence-directory]");
const baseline = resolve(baselineArg);
const scratch = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "trio-scripted-"));
const evidence = resolve(process.argv[3] ?? process.env.TRIO_SCRIPTED_EVIDENCE ?? join(scratch, "evidence"));
mkdirSync(evidence, { recursive: true });
const nl = String.fromCharCode(10);
const json = (name: string, value: unknown) => writeFileSync(join(evidence, name), JSON.stringify(value, null, 2) + nl);
const git = (dir: string, ...args: string[]) => command(dir, "git", args).out.trim();

function freePort(): Promise<number> {
  return new Promise((done, reject) => {
    const server = createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") return reject(new Error("No free port"));
      server.close(() => done(address.port));
    });
  });
}

let passed = false;
try {
  const remotes = join(scratch, "remotes");
  const remote = join(remotes, "example/plumbing.git");
  mkdirSync(join(remotes, "example"), { recursive: true });
  git(scratch, "clone", "--bare", "-q", baseline, remote);
  const revision = git(baseline, "rev-parse", "HEAD");
  git(remote, "update-ref", "refs/heads/main", revision);
  git(remote, "symbolic-ref", "HEAD", "refs/heads/main");

  const bin = join(scratch, "bin");
  mkdirSync(bin);
  copyFileSync(join(fixtureDir, "scripted-builder.cjs"), join(bin, "opencode"));
  chmodSync(join(bin, "opencode"), 0o755);
  rmSync(join(evidence, "builder.jsonl"), { force: true });
  const forge = [
    "#!/usr/bin/env node",
    "const a = process.argv.slice(2);",
    "const fs = require('node:fs');",
    "if (a[0] === 'issue' && a[1] === 'list') { console.log('[]'); process.exit(0); }",
    "if (a[0] === 'issue' && a[1] === 'create') { console.log('https://github.com/example/plumbing/issues/1'); process.exit(0); }",
    "if (a[0] === 'pr' && a[1] === 'create') {",
    "  fs.writeFileSync(process.env.TRIO_FAKE_BRANCH, a[a.indexOf('--head') + 1]);",
    "  console.log('https://github.com/example/plumbing/pull/1'); process.exit(0);",
    "}",
    "console.error('Scripted forge does not support: ' + a.slice(0, 2).join(' ')); process.exit(1);",
  ].join(nl);
  writeFileSync(join(bin, "gh"), forge + nl);
  chmodSync(join(bin, "gh"), 0o755);

  for (const key of Object.keys(process.env)) {
    if (key.startsWith("AWS_") || key.startsWith("VERCEL_") || ["GH_TOKEN", "GITHUB_TOKEN", "TRIO_API_KEY", "TRIO_TARGET_ROOT", "TRIO_PROVIDER"].includes(key)) delete process.env[key];
  }
  Object.assign(process.env, {
    PATH: bin + delimiter + (process.env.PATH ?? ""),
    GITHUB_TOKEN: "stand-in",
    TRIO_DELIVERY_MODE: "github",
    TRIO_BUILDER_DRIVER: "opencode",
    TRIO_TEAMS: "truecontact",
    TRIO_TEAM: "truecontact",
    TRIO_OPENCODE_BIN: join(bin, "opencode"),
    TRIO_PROVIDER: "openai-compatible",
    TRIO_MODEL: "scripted-builder",
    TRIO_BASE_URL: "http://127.0.0.1:9",
    TRIO_API_KEY: "stand-in",
    TRIO_FAKE_EVIDENCE: evidence,
    TRIO_FAKE_BRANCH: join(scratch, "branch"),
    TURBO_CONCURRENCY: "2",
    TURBO_UI: "false",
    COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "url.file://" + remotes + "/.insteadOf",
    GIT_CONFIG_VALUE_0: "https://github.com/",
  });

  let modelCalls = 0;
  const provider: ModelProvider = {
    id: "openai-compatible",
    modelId: "scripted-builder",
    complete: async () => { modelCalls += 1; throw new Error("The scripted rehearsal forbids model calls."); },
  };
  const originalFetch = globalThis.fetch;
  let mergedSha = "";
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url === "https://api.github.com/repos/example/plumbing/pulls/1/merge" && init?.method === "PUT") {
      const branch = readFileSync(join(scratch, "branch"), "utf8").trim();
      const merger = join(scratch, "merger");
      git(scratch, "clone", "-q", remote, merger);
      git(merger, "fetch", "-q", "origin", branch);
      git(merger, "-c", "user.name=trio-rehearsal", "-c", "user.email=trio-rehearsal@localhost", "merge", "--squash", "FETCH_HEAD");
      git(merger, "-c", "user.name=trio-rehearsal", "-c", "user.email=trio-rehearsal@localhost", "commit", "-q", "-m", "Merge scripted builder change");
      git(merger, "push", "-q", "origin", "main");
      mergedSha = git(remote, "rev-parse", "refs/heads/main");
      return new Response(JSON.stringify({ sha: mergedSha, merged: true }), { status: 200, headers: { "content-type": "application/json" } });
    }
    const parsed = new URL(url);
    if (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost") return originalFetch(input, init);
    throw new Error("The scripted rehearsal blocked an external request: " + parsed.origin);
  };

  const dataDir = join(scratch, "data");
  mkdirSync(dataDir);
  const teamDir = join(dataDir, "teams", "truecontact");
  const repo = {
    name: "app",
    repo: "example/plumbing",
    defaultBranch: "main",
    stack: "turborepo",
    ownedPaths: ["apps/truecontact-*/**", "packages/truecontact-*/**"],
    sharedPaths: [
      { path: "turbo.json", owner: "truecontact" },
      { path: "pnpm-lock.yaml", owner: "truecontact" },
      { path: "pnpm-workspace.yaml", owner: "truecontact" },
      { path: "package.json", owner: "truecontact" },
      { path: ".github/**", owner: "truecontact" },
      { path: ".trio/**", owner: "truecontact" },
      { path: "packages/eslint-config/**", owner: "truecontact" },
      { path: "packages/typescript-config/**", owner: "truecontact" },
      { path: "packages/ui/**", owner: "truecontact" },
    ],
  };
  console.log("Scripted builder rehearsal from " + revision);
  const delivered = await runEngineer({
    team: "truecontact",
    title: "Change the home page text",
    plan: "Change one sentence on the home page and add a browser journey for it.",
    repos: [repo] as Parameters<typeof runEngineer>[0]["repos"],
    teamDir,
    provider,
    dataDir,
  });
  json("delivery.json", delivered);
  for (const check of delivered.checks) console.log(check.name + ": " + (check.ok ? "pass" : "FAIL"));
  assert.equal(delivered.checks.every((check) => check.ok), true, JSON.stringify(delivered.checks.filter((check) => !check.ok), null, 2));
  assert.ok(delivered.pullUrl, "No pull request was created");
  const checkout = checkoutPath(teamDir, repo as Parameters<typeof checkoutPath>[1]);
  const builder = readFileSync(join(evidence, "builder.jsonl"), "utf8").trim().split(nl).map((line) => JSON.parse(line) as { event: string; command?: string; status?: number; output?: string });
  assert.equal(builder.filter((entry) => entry.event === "turn").length, 1, "Expected exactly one builder turn");
  const commands = builder.filter((entry) => entry.event === "command");
  assert.equal(commands.length, 7);
  assert.ok(commands.every((entry) => entry.status === 0));
  assert.ok(commands.find((entry) => entry.command === "pnpm run test")?.output?.includes("plumbing.spec.ts"));

  const gate = command(checkout, process.execPath, ["scripts/trio-product-gate.mjs"]);
  console.log("Product gate: " + gate.out.trim());
  const changed = git(checkout, "diff", "--name-only", revision, delivered.commit).split(nl).filter(Boolean);
  const productChanges = changed.filter((file) => !file.startsWith(".trio/") && !file.startsWith(".trio-delivery/"));
  assert.deepEqual(productChanges.sort(), ["apps/truecontact-web/app/page.tsx", "apps/truecontact-web/tests/plumbing.spec.ts"]);
  const qa = await runQualityAssurance({ commit: delivered.commit, checks: delivered.checks, urls: [], mode: "github" });
  assert.equal(qa.verdict, "pass", JSON.stringify(qa));
  const brief = draftEngineeringBrief({ request: "Change the home page text", index: indexRepository(checkout) });
  const proof = await captureDeliveryProof({
    teamDir,
    commit: delivered.commit,
    criteria: brief.acceptance.userFacing.map((item) => item.id),
    acceptance: brief.acceptance,
    repos: [repo] as Parameters<typeof captureDeliveryProof>[0]["repos"],
  });
  json("proof.json", proof);
  const proofRoot = join(teamDir, "proof");
  if (existsSync(proofRoot)) {
    cpSync(proofRoot, join(evidence, "proof"), { recursive: true });
  }
  assert.equal(proof.ok, true, proof.detail);
  console.log("Trio proof: " + proof.detail);
  const merged = await mergePullRequest({ pullUrl: delivered.pullUrl, title: "Change the home page text" });
  assert.equal(merged.ok, true, JSON.stringify(merged));
  assert.equal(git(remote, "rev-parse", "main"), mergedSha);
  console.log("Merged locally: " + mergedSha);

  const mergedDir = join(scratch, "merged");
  git(scratch, "clone", "-q", remote, mergedDir);
  command(mergedDir, "pnpm", ["install", "--frozen-lockfile", "--prefer-offline"]);
  command(mergedDir, "pnpm", ["run", "build"]);
  const finalGate = command(mergedDir, "pnpm", ["run", "gate"]);
  writeFileSync(join(evidence, "merged-gate.log"), finalGate.out);
  console.log("Merged main gate: pass");

  const web = join(mergedDir, "apps/truecontact-web");
  const requireWeb = createRequire(join(web, "package.json"));
  const port = await freePort();
  const server = spawn(process.execPath, [requireWeb.resolve("next/dist/bin/next"), "start", "-p", String(port), "-H", "127.0.0.1"], {
    cwd: web, env: process.env, detached: true, stdio: ["ignore", "pipe", "pipe"],
  });
  let serverLog = "";
  server.stdout?.on("data", (data) => { serverLog += String(data); });
  server.stderr?.on("data", (data) => { serverLog += String(data); });
  const artifacts: string[] = [];
  try {
    const url = "http://127.0.0.1:" + String(port);
    let ready = false;
    for (let i = 0; i < 100; i += 1) {
      try {
        const response = await originalFetch(url);
        if (response.ok) { ready = true; break; }
      } catch {}
      await new Promise((done) => setTimeout(done, 200));
    }
    assert.equal(ready, true, serverLog);
    const loaded = await import(pathToFileURL(requireWeb.resolve("@playwright/test")).href) as typeof import("@playwright/test") & { default?: typeof import("@playwright/test") };
    const playwright = loaded.chromium ? loaded : loaded.default;
    if (playwright === undefined) throw new Error("Playwright did not load.");
    const browser = await playwright.chromium.launch();
    try {
      for (const [width, height] of [[1280, 800], [390, 844]] as const) {
        const context = await browser.newContext({ viewport: { width, height }, recordVideo: { dir: join(evidence, "video-" + String(width)), size: { width, height } } });
        const page = await context.newPage();
        try {
          await page.goto(url);
          const text = page.getByText("TrueContact plumbing check is visible.", { exact: true });
          await playwright.expect(text).toBeVisible();
          await playwright.expect(text).toBeInViewport();
          const screenshot = join(evidence, "home-" + String(width) + ".png");
          await page.screenshot({ path: screenshot, fullPage: false });
          artifacts.push(screenshot);
          await page.waitForTimeout(500);
        } finally {
          await context.close();
        }
        const video = page.video();
        assert.ok(video);
        const destination = join(evidence, "home-" + String(width) + ".webm");
        await video.saveAs(destination);
        artifacts.push(destination);
        for (const file of artifacts.slice(-2)) assert.ok(existsSync(file) && statSync(file).size > 0, file);
        console.log("Playwright proof " + String(width) + ": screenshot and video saved");
      }
    } finally {
      await browser.close();
    }
  } finally {
    if (server.pid !== undefined) {
      try { process.kill(-server.pid, "SIGTERM"); } catch {}
    }
    writeFileSync(join(evidence, "server.log"), serverLog);
  }
  assert.equal(modelCalls, 0);
  const clean = spawnSync("git", ["status", "--porcelain", "--untracked-files=all"], { cwd: mergedDir, encoding: "utf8" });
  assert.equal(clean.status, 0);
  assert.equal(clean.stdout.trim(), "");
  json("result.json", { ok: true, baseline: revision, deliveredCommit: delivered.commit, mergedCommit: mergedSha, changed, modelCalls, artifacts });
  passed = true;
  console.log("Scripted builder rehearsal passed. Evidence: " + evidence);
} finally {
  if (passed || process.env.TRIO_KEEP_REHEARSAL !== "1") {
    if (evidence === join(scratch, "evidence")) {
      console.log("Retaining temporary directory because it contains the evidence: " + scratch);
    } else {
      rmSync(scratch, { recursive: true, force: true });
    }
  } else {
    console.log("Retained rehearsal directory: " + scratch);
  }
}
