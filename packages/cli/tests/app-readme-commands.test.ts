import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { createTempDir, deleteTempDir } from "../../../platform/gate/src/temp-dir.ts";
import { tarballInstallNoise } from "../../../platform/gate/src/tarball-build.ts";
import { appReadmeCommands } from "../src/app-commands.ts";
import { createApp } from "../src/new-app.ts";
import { trioRootFrom, trioVersion } from "../src/version.ts";

const trio = trioRootFrom(import.meta.url);

function outputOf(result: { stdout?: string; stderr?: string }): string {
  return `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
}

test("each command in the generated README runs in a fresh app", { timeout: 900_000 }, () => {
  const packed = createTempDir("trio-readme-pack-");
  const runner = createTempDir("trio-readme-runner-");
  const parent = createTempDir("trio-readme-app-");
  const app = join(parent, "shop");
  let dev: ReturnType<typeof spawn> | undefined;
  try {
    const packedResult = spawnSync(process.execPath, ["--experimental-strip-types", "scripts/pack-release.ts", packed], {
      cwd: trio,
      encoding: "utf8",
      timeout: 180_000,
    });
    assert.equal(packedResult.status, 0, outputOf(packedResult));
    const version = trioVersion(trio);
    const runtime = join(packed, `trio-runtime-${version}.tgz`);
    const framework = join(packed, `trio-${version}.tgz`);
    assert.equal(existsSync(runtime), true);
    assert.equal(existsSync(framework), true);
    writeFileSync(join(runner, "package.json"), `${JSON.stringify({ dependencies: { trio: framework } })}\n`);
    assert.equal(createApp(app, process.env, runner), 0);
    const readme = readFileSync(join(app, "README.md"), "utf8");
    const commands = appReadmeCommands(readme);
    const runtimeCommand = commands.find((command) => command.startsWith("pnpm add -w "));
    const addCommand = commands.find((command) => command.startsWith("pnpm exec trio add team "));
    assert.equal(commands[0], "pnpm install --config.frozen-lockfile=false");
    assert.equal(
      commands.at(-1),
      "TRIO_DEV_SECRETS=1 TRIO_SECRETS_FILE=$PWD/test-results/portal.secret pnpm dev",
    );
    assert.match(runtimeCommand ?? "", /^pnpm add -w https:\/\/github\.com\/gwasan\/trio\/releases\/download\/v.+\/trio-runtime-.+\.tgz$/);
    assert.match(addCommand ?? "", /^pnpm exec trio add team \S+ --web-stack nextjs --api-stack nestjs$/);
    assert.ok(commands.includes('export PATH="$PWD/bin:$PATH"'));
    assert.ok(commands.includes("pnpm exec turbo run build --cache=local:rw"));
    assert.ok(commands.includes("pnpm gate"));
    const script = [
      "set -eu",
      ...commands
        .filter((command) => command !== "pnpm dev" && !command.endsWith(" pnpm dev"))
        .map((command) => (command.startsWith("pnpm add -w ") ? `pnpm add -w ${runtime}` : command)),
    ].join("\n");
    const env: NodeJS.ProcessEnv = { ...process.env, CI: "true" };
    delete env.PORT;
    const ran = spawnSync("sh", ["-c", script], {
      cwd: app,
      encoding: "utf8",
      env,
      timeout: 600_000,
      maxBuffer: 30 * 1024 * 1024,
    });
    const ranOutput = outputOf(ran);
    assert.equal(ran.status, 0, ranOutput);
    assert.equal(tarballInstallNoise(ranOutput), false, ranOutput);
    assert.equal(existsSync(join(app, "apps", "payments")), true);
    const port = "18082";
    dev = spawn("pnpm", ["dev"], {
      cwd: app,
      env: { ...env, PORT: port },
      detached: true,
      stdio: "ignore",
    });
    dev.unref();
    const deadline = Date.now() + 60_000;
    let health = "";
    while (Date.now() < deadline) {
      const probe = spawnSync("curl", ["-fsS", `http://127.0.0.1:${port}/health`], { encoding: "utf8" });
      if (probe.status === 0) {
        health = probe.stdout;
        break;
      }
      spawnSync("sleep", ["1"]);
    }
    assert.equal(health, '{"status":"ok"}');
  } finally {
    if (dev?.pid !== undefined) {
      try {
        process.kill(-dev.pid, "SIGTERM");
      } catch {
        try {
          process.kill(dev.pid, "SIGTERM");
        } catch {
          // The portal already exited.
        }
      }
    }
    deleteTempDir(packed);
    deleteTempDir(runner);
    deleteTempDir(parent);
  }
});
