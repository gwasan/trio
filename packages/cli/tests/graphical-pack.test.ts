import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { after, test } from "node:test";

import fc from "fast-check";

import { applyAllowBuilds, pnpmVersion } from "../src/git-build.ts";
import { trioRootFrom } from "../src/version.ts";

const trio = trioRootFrom(import.meta.url);
const propertySeed = 20261216;
const propertyRuns = 100;

const notRuntime = [
  "platform/graphical-answers/fixtures/",
  "platform/graphical-answers/eval/",
  "dist/platform/graphical-answers/fixtures/",
  "dist/platform/graphical-answers/eval/",
] as const;

type Packed = {
  readonly dir: string;
  readonly tarball: string;
  readonly files: readonly string[];
};

let packed: Promise<Packed> | undefined;

function catalogNames(root: string): string[] {
  const base = join(root, "platform/graphical-answers/catalog");
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) {
        walk(path);
        continue;
      }
      found.push(relative(base, path).replaceAll("\\", "/"));
    }
  };
  walk(base);
  return found.sort();
}

function packTrio(): Promise<Packed> {
  packed ??= new Promise((resolve, reject) => {
    const dir = mkdtempSync(join(tmpdir(), "trio-graphical-pack-"));
    try {
      let packedRun = spawnSync("pnpm", ["pack", "--pack-destination", dir], {
        cwd: trio,
        encoding: "utf8",
        timeout: 180_000,
        maxBuffer: 20 * 1024 * 1024,
      });
      if (packedRun.status !== 0) {
        packedRun = spawnSync("pnpm", ["pack", "--pack-destination", dir], {
          cwd: trio,
          encoding: "utf8",
          timeout: 180_000,
          maxBuffer: 20 * 1024 * 1024,
        });
      }
      if (packedRun.status !== 0) {
        const output = `${packedRun.stdout ?? ""}${packedRun.stderr ?? ""}${packedRun.error?.message ?? ""}`.trim();
        throw new Error(output === "" ? "pnpm pack failed" : output);
      }
      const name = readdirSync(dir).find((file) => file.endsWith(".tgz"));
      if (name === undefined) throw new Error("pnpm pack did not write a tarball");
      const tarball = join(dir, name);
      const files = execFileSync("tar", ["-tzf", tarball], { encoding: "utf8" })
        .split("\n")
        .filter((line) => line !== "");
      resolve({ dir, tarball, files });
    } catch (error) {
      rmSync(dir, { recursive: true, force: true });
      reject(error instanceof Error ? error : new Error("pnpm pack failed"));
    }
  });
  return packed;
}

after(async () => {
  if (packed === undefined) return;
  const result = await packed.catch(() => undefined);
  if (result !== undefined) rmSync(result.dir, { recursive: true, force: true });
});

const packedChatScript = "package/dist/platform/graphical-answers/chat.js";

function catalogStaysPacked(files: readonly string[], name: string, omitted: string): boolean {
  const catalog = `package/dist/platform/graphical-answers/catalog/${name}`;
  return files.includes(catalog) && files.includes(packedChatScript) && files.every((file) => !file.includes(omitted));
}

test("the packed file list keeps the graphical answers catalog", async () => {
  const options = { seed: propertySeed, numRuns: propertyRuns };
  assert.equal(options.seed, 20261216);
  assert.ok(options.numRuns >= 100);
  const names = catalogNames(trio);
  const first = names[0];
  assert.ok(first !== undefined);
  const { files } = await packTrio();
  fc.assert(
    fc.property(
      fc.constantFrom(first, ...names.slice(1)),
      fc.constantFrom(...notRuntime),
      (name, omitted) => catalogStaysPacked(files, name, omitted),
    ),
    options,
  );
});

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "trio-graphical-app-"));
}

function writeAllowBuilds(dir: string): void {
  const version = pnpmVersion();
  if (version === undefined) throw new Error("pnpm was not found");
  writeFileSync(join(dir, "pnpm-workspace.yaml"), applyAllowBuilds("", version));
}

function unlinkInstalledTrio(root: string): void {
  const link = join(root, "node_modules/trio");
  try {
    if (lstatSync(link).isSymbolicLink()) unlinkSync(link);
  } catch {
    return;
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      probe.close((error) => {
        if (error !== undefined) reject(error);
        else resolve(port);
      });
    });
  });
}

function fakeProviderEnv(app: string, secrets: string, port: number): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    TRIO_APP_ROOT: app,
    TRIO_SECRETS_FILE: secrets,
    PORT: String(port),
    TRIO_PROVIDER: "fake",
  };
  for (const key of [
    "TRIO_BEDROCK_MODE",
    "TRIO_BASE_URL",
    "TRIO_API_KEY",
    "TRIO_API_KEY_ENV",
    "TRIO_MODEL",
    "TRIO_PROVIDER_PATH",
    "TRIO_PROVIDER_HEADERS",
  ]) {
    delete env[key];
  }
  return env;
}

async function waitForHealth(port: number, child: ChildProcess, log: () => string): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`portal exited ${child.exitCode}\n${log()}`);
    try {
      const health = await fetch(`http://127.0.0.1:${port}/health`);
      if (health.status === 200) return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100));
      continue;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`portal did not answer /health\n${log()}`);
}

test("a packed app with graphical answers on gets a fake-provider answer", { timeout: 300_000 }, async () => {
  const { tarball, files } = await packTrio();
  const packedConfig = execFileSync("tar", ["-xOzf", tarball, "package/config/base.yaml"], { encoding: "utf8" });
  assert.match(packedConfig, /graphical_answers:\s*false/);
  assert.equal(files.some((file) => file.includes("platform/graphical-answers/eval/")), false);
  assert.equal(files.some((file) => file.includes("platform/graphical-answers/fixtures/")), false);
  const runner = tempDir();
  const app = tempDir();
  const secretsDir = tempDir();
  const secrets = join(secretsDir, "secrets");
  writeFileSync(secrets, "team-payments-password=correct-horse\n", { mode: 0o600 });
  let child: ChildProcess | undefined;
  try {
    writeFileSync(join(runner, "package.json"), `${JSON.stringify({ name: "trio-runner", private: true })}\n`);
    writeAllowBuilds(runner);
    execFileSync("pnpm", ["add", "--config.strict-dep-builds=true", tarball], { cwd: runner, stdio: "pipe", timeout: 180_000 });
    execFileSync("pnpm", ["exec", "create-trio", app], { cwd: runner, stdio: "pipe", timeout: 60_000 });
    execFileSync("pnpm", ["exec", "trio", "add", "team", "payments", "--dir", app], {
      cwd: runner,
      stdio: "pipe",
      timeout: 60_000,
    });
    const appPackage = JSON.parse(readFileSync(join(app, "package.json"), "utf8")) as {
      dependencies: Record<string, string>;
    };
    delete appPackage.dependencies.trio;
    writeFileSync(join(app, "package.json"), `${JSON.stringify(appPackage, null, 2)}\n`);
    execFileSync("pnpm", ["add", "-w", "--config.strict-dep-builds=true", tarball], { cwd: app, stdio: "pipe", timeout: 180_000 });
    writeFileSync(
      join(app, "config/base.yaml"),
      "ui:\n  graphical_answers: true\n  github_token: env:GITHUB_TOKEN\n  github_repository: gwasan/trio\n",
    );
    const serverJs = join(app, "node_modules/trio/dist/platform/portal/src/server.js");
    const port = await freePort();
    let output = "";
    child = spawn(process.execPath, [serverJs], {
      cwd: app,
      env: fakeProviderEnv(app, secrets, port),
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout?.on("data", (chunk: Buffer) => {
      output += chunk.toString();
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      output += chunk.toString();
    });
    await waitForHealth(port, child, () => output);
    const response = await fetch(`http://127.0.0.1:${port}/team/payments/chat`, {
      method: "POST",
      headers: { authorization: "Bearer correct-horse", "content-type": "application/json" },
      body: JSON.stringify({ text: "hello" }),
    });
    const body = await response.text();
    assert.equal(response.status, 200, `${body}\n${output}`);
    const parsed = JSON.parse(body) as { component?: unknown; messages?: unknown; error?: unknown; fallback?: unknown };
    assert.equal(parsed.error, undefined);
    assert.equal(parsed.component, "Text");
    assert.equal(parsed.fallback, true);
    assert.ok(Array.isArray(parsed.messages) && parsed.messages.length > 0);
    assert.match(body, /merged pull requests/);
    const script = await fetch(`http://127.0.0.1:${port}/graphical/chat.js`);
    const scriptBody = await script.text();
    const scriptType = script.headers.get("content-type") ?? "";
    assert.equal(script.status, 200, scriptBody);
    assert.match(scriptType, /javascript/);
    assert.match(scriptBody, /graphical-form/);
    assert.equal(scriptBody.includes("The chat script could not be built."), false);
  } finally {
    if (child !== undefined && child.exitCode === null) {
      child.kill("SIGTERM");
      const exited = once(child, "exit");
      const timer = setTimeout(() => child?.kill("SIGKILL"), 5_000);
      await exited;
      clearTimeout(timer);
    }
    unlinkInstalledTrio(runner);
    rmSync(runner, { recursive: true, force: true });
    unlinkInstalledTrio(app);
    rmSync(app, { recursive: true, force: true });
    rmSync(secretsDir, { recursive: true, force: true });
  }
});
