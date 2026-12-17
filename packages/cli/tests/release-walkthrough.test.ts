import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { releaseWorkspaceYaml } from "../../../platform/gate/src/runtime-pack.ts";
import { trioRootFrom } from "../src/version.ts";

const trio = trioRootFrom(import.meta.url);
const version = (JSON.parse(readFileSync(join(trio, "package.json"), "utf8")) as { version: string }).version;

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "trio-release-"));
}

function newApplicationScript(): string {
  const readme = readFileSync(join(trio, "README.md"), "utf8");
  const script = [...readme.matchAll(/```sh\n([\s\S]*?)```/g)]
    .map((match) => match[1] ?? "")
    .find((text) => text.includes("create-trio") && text.includes("trio-runtime-"));
  if (script === undefined) throw new Error("README new application steps were not found");
  return script;
}

function corepackEnv(pnpmVersion: string): { env: NodeJS.ProcessEnv; home: string } {
  const home = tempDir();
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    COREPACK_HOME: home,
    COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
  };
  delete env.PORT;
  delete env.PNPM_HOME;
  const prepared = spawnSync("corepack", ["prepare", `pnpm@${pnpmVersion}`, "--activate"], {
    env,
    encoding: "utf8",
    timeout: 120_000,
  });
  assert.equal(prepared.status, 0, `${pnpmVersion}\n${prepared.stdout ?? ""}\n${prepared.stderr ?? ""}`);
  return { env, home };
}

function portalCommands(root: string): string[] {
  const listed = spawnSync("ps", ["-eo", "pid,cmd"], { encoding: "utf8" });
  return (listed.stdout ?? "")
    .split("\n")
    .filter((line) => line.includes(root) && /platform\/portal\/src\/server\.(?:js|ts)/.test(line));
}

function tarballPackage(tarball: string): {
  name?: string;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
} {
  const text = execFileSync("tar", ["-xOzf", tarball, "package/package.json"], { encoding: "utf8" });
  return JSON.parse(text) as {
    name?: string;
    dependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>;
    peerDependencies?: Record<string, string>;
  };
}

function localScript(packed: string): string {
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

test(
  "the README block on corepack pnpm 10.33.4 and pnpm 12.29.0 builds five teams",
  { timeout: 1_200_000 },
  () => {
    const packed = tempDir();
    const packedResult = spawnSync(process.execPath, ["--experimental-strip-types", "scripts/pack-release.ts", packed], {
      cwd: trio,
      encoding: "utf8",
      timeout: 300_000,
      maxBuffer: 20 * 1024 * 1024,
    });
    assert.equal(packedResult.status, 0, `${packedResult.stdout ?? ""}\n${packedResult.stderr ?? ""}`);
    const runtimePackage = tarballPackage(join(packed, `trio-runtime-${version}.tgz`));
    assert.equal(runtimePackage.dependencies?.["@trio/runtime"], undefined);
    const gatePackage = tarballPackage(join(packed, `trio-gate-${version}.tgz`));
    const runtimeTarball = `https://github.com/gwasan/trio/releases/download/v${version}/trio-runtime-${version}.tgz`;
    assert.equal(gatePackage.dependencies?.["@trio/runtime"], undefined);
    assert.equal(gatePackage.optionalDependencies?.["@trio/runtime"], undefined);
    assert.equal(gatePackage.peerDependencies?.["@trio/runtime"], runtimeTarball);
    const script = localScript(packed);
    assert.equal(script.includes("github.com/gwasan/trio/releases/download"), false);
    const schema = join(trio, ".venv/bin/check-jsonschema");
    try {
      for (const pnpmVersion of ["10.33.4", "12.29.0"]) {
        const prepared = corepackEnv(pnpmVersion);
        const env = prepared.env;
        const pnpmHome = prepared.home;
        if (existsSync(schema)) env.TRIO_JSONSCHEMA_BIN = schema;
        for (const name of [`trio-${version}.tgz`, `trio-runtime-${version}.tgz`, `trio-gate-${version}.tgz`]) {
          const alone = tempDir();
          try {
            writeFileSync(join(alone, "pnpm-workspace.yaml"), releaseWorkspaceYaml(version).replaceAll(
              `https://github.com/gwasan/trio/releases/download/v${version}/trio-runtime-${version}.tgz`,
              join(packed, `trio-runtime-${version}.tgz`),
            ));
            const added = spawnSync("pnpm", ["add", join(packed, name)], {
              cwd: alone,
              encoding: "utf8",
              env,
              timeout: 240_000,
              maxBuffer: 20 * 1024 * 1024,
            });
            const output = `${added.stdout ?? ""}\n${added.stderr ?? ""}`;
            assert.equal(added.status, 0, `${pnpmVersion} ${name}\n${output}`);
            assert.equal(output.includes("ERR_PNPM_LINKED_PKG_DIR_NOT_FOUND"), false, name);
            assert.equal(output.includes("file:../../platform/agent-runtime"), false, name);
          } finally {
            rmSync(alone, { recursive: true, force: true });
          }
        }
        const parent = tempDir();
        try {
          // pnpm 12's corepack file is the shebang-less launcher beside pnpm-native.
          // Turbo execs whichever `pnpm` is first on PATH. The shell can run that
          // file; Turbo reports Exec format error (os error 8).
          if (pnpmVersion.startsWith("12.")) {
            env.PATH = `${join(pnpmHome, "v1", "pnpm", pnpmVersion)}:${env.PATH ?? ""}`;
          }
          assert.equal(env.PORT, undefined);
          assert.match(script, /export PORT="\$\{PORT:-18080\}"/);
          assert.match(script, /export PATH="\$PWD\/bin:\$PATH"/);
          assert.match(script, /kill -- -"\$pid"/);
          const started = Date.now();
          const walk = spawnSync("sh", ["-c", script], {
            cwd: parent,
            encoding: "utf8",
            env,
            timeout: 420_000,
            maxBuffer: 20 * 1024 * 1024,
          });
          const output = `${walk.stdout ?? ""}\n${walk.stderr ?? ""}`;
          const elapsed = Date.now() - started;
          const workspacePath = join(parent, "trio-demo", "pnpm-workspace.yaml");
          const workspace = existsSync(workspacePath) ? readFileSync(workspacePath, "utf8") : "";
          const launcher = join(parent, "trio-demo", "bin", "pnpm");
          const launcherMode = existsSync(launcher) ? (statSync(launcher).mode & 0o777).toString(8) : "missing";
          assert.equal(walk.status, 0, `${pnpmVersion} ${elapsed}ms launcher ${launcherMode}\n${output}\n${workspace}`);
          assert.equal(workspace.includes("minimumReleaseAge: 0"), false, workspace);
          assert.equal(workspace.includes("minimumReleaseAgeExclude"), false, workspace);
          assert.match(output, /\{"status":"ok"\}/);
          assert.equal(output.includes("Exec format error"), false, `${pnpmVersion}\n${output}`);
          assert.equal(output.includes("ERR_MODULE_NOT_FOUND"), false, pnpmVersion);
          assert.equal(output.includes("ERR_PNPM_LINKED_PKG_DIR_NOT_FOUND"), false, pnpmVersion);
          assert.equal(output.includes("ERR_PNPM_IGNORED_BUILDS"), false, pnpmVersion);
          const left = portalCommands(parent);
          assert.deepEqual(left, [], `${pnpmVersion} left a portal running\n${left.join("\n")}\n${output}`);
          const app = join(parent, "trio-demo");
          env.PATH = `${join(app, "bin")}:${env.PATH ?? ""}`;
          const dependency = (
            JSON.parse(readFileSync(join(app, "package.json"), "utf8")) as { dependencies: Record<string, string> }
          ).dependencies;
          assert.equal(dependency.trio?.includes(".tgz"), true, dependency.trio);
          assert.equal(existsSync(join(app, "node_modules/trio/dist/platform/portal/src/server.js")), true);
          assert.equal(existsSync(join(app, "node_modules/@trio/runtime/package.json")), true);
          // The README block already added payments with both area stacks.
          for (const team of ["accounts", "catalog", "orders", "support"]) {
            const added = spawnSync(
              "pnpm",
              ["exec", "trio", "add", "team", team, "--web-stack", "nextjs", "--api-stack", "nestjs"],
              {
                cwd: app,
                encoding: "utf8",
                env,
                timeout: 120_000,
                maxBuffer: 20 * 1024 * 1024,
              },
            );
            assert.equal(added.status, 0, `${pnpmVersion} ${team}\n${added.stdout ?? ""}\n${added.stderr ?? ""}`);
          }
          for (const team of ["payments", "accounts", "catalog", "orders", "support"]) {
            const yaml = readFileSync(join(app, "config/teams", team, "team.yaml"), "utf8");
            assert.match(yaml, /web: nextjs/, `${pnpmVersion} ${team}\n${yaml}`);
            assert.match(yaml, /api: nestjs/, `${pnpmVersion} ${team}\n${yaml}`);
          }
          const buildStarted = Date.now();
          const built = spawnSync("pnpm", ["exec", "turbo", "run", "build", "--cache=local:rw", "--output-logs=full"], {
            cwd: app,
            encoding: "utf8",
            env,
            timeout: 180_000,
            maxBuffer: 20 * 1024 * 1024,
          });
          const buildElapsed = Date.now() - buildStarted;
          const buildOutput = `${built.stdout ?? ""}\n${built.stderr ?? ""}`;
          assert.equal(built.status, 0, `${pnpmVersion} five teams ${buildElapsed}ms\n${buildOutput}`);
          assert.equal(buildOutput.includes("Exec format error"), false, `${pnpmVersion}\n${buildOutput}`);
          assert.match(buildOutput, /@app\/orders-api:build/);
          assert.match(buildOutput, /@app\/payments-web:build/);
          const afterTeams = readFileSync(workspacePath, "utf8");
          assert.equal(afterTeams.includes("minimumReleaseAgeExclude"), false, afterTeams);
          const gated = spawnSync("pnpm", ["gate"], {
            cwd: app,
            encoding: "utf8",
            env,
            timeout: 180_000,
            maxBuffer: 20 * 1024 * 1024,
          });
          assert.equal(gated.status, 0, `${pnpmVersion} gate\n${gated.stdout ?? ""}\n${gated.stderr ?? ""}`);
          console.log(`walkthrough ${pnpmVersion} verbatim ${elapsed}ms five-team build ${buildElapsed}ms`);
        } finally {
          for (const line of portalCommands(parent)) {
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
          rmSync(parent, { recursive: true, force: true });
          rmSync(pnpmHome, { recursive: true, force: true });
        }
      }
    } finally {
      rmSync(packed, { recursive: true, force: true });
    }
  },
);
