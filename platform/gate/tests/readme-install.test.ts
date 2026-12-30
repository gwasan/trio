import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { envWithPnpmStore } from "../src/pnpm-store.ts";
import { repoRoot } from "../src/repo-root.ts";
import { spawnText } from "../src/spawn-text.ts";
import { createTempDir, deleteTempDir } from "../src/temp-dir.ts";

const root = repoRoot(import.meta.url);
const version = (JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string }).version;
const releaseUrl = `https://github.com/gwasan/trio/releases/download/v${version}/`;

function newApplicationScript(): string {
  const readme = readFileSync(join(root, "README.md"), "utf8");
  const script = [...readme.matchAll(/```sh\n([\s\S]*?)```/g)]
    .map((match) => match[1] ?? "")
    .find((text) => text.includes("create-trio") && text.includes("trio-runtime-"));
  if (script === undefined) throw new Error("README new application steps were not found");
  return script;
}

function freePort(): Promise<number> {
  const probe = createServer();
  return new Promise((resolve, reject) => {
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

// A server in this process cannot answer while spawnSync runs the install.
function serveTarballs(dir: string, port: number): ChildProcess {
  return spawn("python3", ["-m", "http.server", String(port), "--bind", "127.0.0.1", "--directory", dir], {
    stdio: "ignore",
  });
}

function pnpmBin(version: string, home: string): string {
  const dir = join(home, "pnpm-pkg");
  const installed = spawnSync("npm", ["install", "--silent", "--prefix", dir, `pnpm@${version}`], {
    encoding: "utf8",
    timeout: 120_000,
  });
  assert.equal(installed.status, 0, `${version}\n${installed.stdout ?? ""}\n${installed.stderr ?? ""}`);
  return join(dir, "node_modules/.bin");
}

function directTarball(dependencies: Record<string, string> | undefined, name: string): void {
  const spec = dependencies?.[name] ?? "";
  assert.match(spec, /^https?:\/\/.+\.tgz$/, `${name} is a direct tarball (${spec})`);
}

test(
  "the README new application block installs, adds a team, and builds on pnpm 10.33.4 and pnpm 12.29.0",
  { timeout: 1_200_000 },
  async () => {
    const packed = createTempDir("trio-readme-pack-");
    const packedResult = spawnSync(process.execPath, ["--experimental-strip-types", "scripts/pack-release.ts", packed], {
      cwd: root,
      encoding: "utf8",
      timeout: 300_000,
      maxBuffer: 20 * 1024 * 1024,
    });
    assert.equal(packedResult.status, 0, `${packedResult.stdout ?? ""}\n${packedResult.stderr ?? ""}`);
    const port = await freePort();
    const server = serveTarballs(packed, port);
    const origin = `http://127.0.0.1:${port}/`;
    const script = newApplicationScript().replaceAll(releaseUrl, origin);
    const ready = spawnSync(
      "curl",
      ["--retry", "20", "--retry-connrefused", "--retry-all-errors", "-fsS", "-o", "/dev/null", origin],
      { timeout: 10_000 },
    );
    assert.equal(ready.status, 0, "the tarball server did not start");
    assert.equal(script.includes("github.com/gwasan/trio/releases/download"), false);
    assert.equal(script.includes("blockExoticSubdeps"), false);
    const schema = join(root, ".venv/bin/check-jsonschema");
    try {
      await Promise.all(
        ["12.29.0", "10.33.4"].map(async (pnpmVersion) => {
          const home = createTempDir("trio-readme-home-");
          const parent = createTempDir("trio-readme-app-");
          const appPort = pnpmVersion.startsWith("12.") ? "18781" : "18780";
          try {
            const binDir = pnpmBin(pnpmVersion, home);
            const env = envWithPnpmStore(
              {
                ...process.env,
                HOME: home,
                XDG_DATA_HOME: join(home, "xdg"),
                PNPM_HOME: join(home, "pnpm-home"),
                npm_config_cache: join(home, "npm-cache"),
                PATH: `${binDir}:${process.env.PATH ?? ""}`,
                PORT: appPort,
                CI: "1",
              },
              join(binDir, "pnpm"),
              join(home, "store-shim"),
            );
            if (existsSync(schema)) env.TRIO_JSONSCHEMA_BIN = schema;
            const started = Date.now();
            const walk = await spawnText("sh", ["-c", script], {
              cwd: parent,
              env,
              timeout: 420_000,
              maxBuffer: 20 * 1024 * 1024,
            });
            const output = `${walk.stdout}\n${walk.stderr}`;
            const elapsed = Date.now() - started;
            assert.equal(walk.status, 0, `${pnpmVersion} ${elapsed}ms\n${output}`);
            assert.equal(output.includes("ERR_PNPM_EXOTIC_SUBDEP"), false, pnpmVersion);
            assert.equal(output.includes("ERR_PNPM_IGNORED_BUILDS"), false, pnpmVersion);
            assert.match(output, /check: ok/);
            assert.match(output, /\{"status":"ok"\}/);
            const runnerPkg = JSON.parse(readFileSync(join(parent, "runner/package.json"), "utf8")) as {
              dependencies?: Record<string, string>;
            };
            const appPkg = JSON.parse(readFileSync(join(parent, "example-app/package.json"), "utf8")) as {
              dependencies?: Record<string, string>;
            };
            for (const name of ["trio", "@trio/runtime", "@trio/gate"]) {
              directTarball(runnerPkg.dependencies, name);
              directTarball(appPkg.dependencies, name);
            }
            const runnerWorkspace = readFileSync(join(parent, "runner/pnpm-workspace.yaml"), "utf8");
            assert.match(runnerWorkspace, /allowBuilds:[\s\S]*\n {2}esbuild: true/);
            assert.equal(runnerWorkspace.includes("blockExoticSubdeps"), false, runnerWorkspace);
            const appWorkspace = readFileSync(join(parent, "example-app/pnpm-workspace.yaml"), "utf8");
            assert.match(appWorkspace, /esbuild: true/);
            assert.equal(appWorkspace.includes("blockExoticSubdeps"), false, appWorkspace);
            assert.match(appWorkspace, new RegExp(`"@trio/runtime": "${version}"`));
            assert.equal(output.includes("ELIFECYCLE"), false, `${pnpmVersion}\n${output}`);
            assert.equal(output.includes("peer @trio/runtime"), false, `${pnpmVersion}\n${output}`);
            const appDir = join(parent, "example-app");
            assert.equal(existsSync(join(appDir, "apps/payments/web/node_modules/next/package.json")), true, pnpmVersion);
            assert.equal(existsSync(join(appDir, "apps/payments/api/node_modules/@nestjs/cli/package.json")), true, pnpmVersion);
            const frameworkStarted = Date.now();
            const framework = await spawnText("pnpm", ["-r", "--workspace-concurrency=2", "run", "build:framework"], {
              cwd: appDir,
              env,
              timeout: 180_000,
              maxBuffer: 20 * 1024 * 1024,
            });
            const frameworkOutput = `${framework.stdout}\n${framework.stderr}`;
            const frameworkElapsed = Date.now() - frameworkStarted;
            assert.equal(framework.status, 0, `${pnpmVersion} build:framework ${frameworkElapsed}ms\n${frameworkOutput}`);
            assert.equal(frameworkOutput.includes("next: not found"), false, pnpmVersion);
            assert.equal(frameworkOutput.includes("nest: not found"), false, pnpmVersion);
            console.log(`readme install ${pnpmVersion} ${elapsed}ms framework ${frameworkElapsed}ms`);
          } finally {
            deleteTempDir(home);
            deleteTempDir(parent);
          }
        }),
      );
    } finally {
      server.kill("SIGTERM");
      deleteTempDir(packed);
    }
  },
);
