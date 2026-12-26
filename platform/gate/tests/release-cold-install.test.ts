import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { sharedPnpmStoreDir } from "../src/pnpm-store.ts";
import { repoRoot } from "../src/repo-root.ts";
import { spawnText } from "../src/spawn-text.ts";
import { readmeReleaseWorkspace, tarballInstallNoise } from "../src/tarball-build.ts";
import { createTempDir, deleteTempDir } from "../src/temp-dir.ts";

const root = repoRoot(import.meta.url);
const nodeBin = dirname(process.execPath);
const version = (JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string }).version;

function pathWithoutMake(): string {
  const dir = join(tmpdir(), "trio-path-without-make");
  if (!existsSync(join(dir, "sh"))) {
    mkdirSync(dir, { recursive: true });
    for (const file of readdirSync("/bin")) {
      if (file === "make") continue;
      symlinkSync(join("/bin", file), join(dir, file));
    }
    for (const file of readdirSync(nodeBin)) {
      const link = join(dir, file);
      if (!existsSync(link)) symlinkSync(join(nodeBin, file), link);
    }
  }
  return dir;
}

function pnpmBinary(version: string): string {
  const dir = join(tmpdir(), `trio-pnpm-${version}`);
  const binary = join(dir, "node_modules/.bin/pnpm");
  if (!existsSync(binary)) {
    execFileSync("npm", ["install", "--silent", "--prefix", dir, `pnpm@${version}`], {
      stdio: "pipe",
      timeout: 180_000,
    });
  }
  if (!existsSync(binary)) throw new Error(`pnpm ${version} did not install a binary`);
  return binary;
}

function packRelease(): string {
  const packed = createTempDir("trio-cold-pack-");
  const result = spawnSync(process.execPath, ["--experimental-strip-types", "scripts/pack-release.ts", packed], {
    cwd: root,
    encoding: "utf8",
    timeout: 300_000,
    maxBuffer: 20 * 1024 * 1024,
  });
  assert.equal(result.status, 0, `${result.stdout ?? ""}\n${result.stderr ?? ""}`);
  return packed;
}

function installScript(packed: string): string {
  const readme = readFileSync(join(root, "README.md"), "utf8");
  const script = [...readme.matchAll(/```sh\n([\s\S]*?)```/g)]
    .map((match) => match[1] ?? "")
    .find((text) => text.includes("create-trio") && text.includes("trio-runtime-"));
  if (script === undefined) throw new Error("README new application steps were not found");
  const cut = script.indexOf("pnpm exec create-trio");
  if (cut < 0) throw new Error("README install step was not found");
  const head = script.slice(0, cut);
  const addAt = head.lastIndexOf("pnpm add");
  if (addAt < 0) throw new Error("README pnpm add step was not found");
  // The published release tarball still depends on the runtime URL. This commit's
  // pack lists that package as a peer.
  const release = `https://github.com/gwasan/trio/releases/download/v${version}/`;
  // The workspace override also names this version's release URL, which does not exist until
  // the tag is released. Install from this commit's packed tarballs, then write the README
  // workspace text back, so the runner file still equals the README block afterwards.
  const local = head.replaceAll(release, `${packed}/`);
  return `${local}cat > pnpm-workspace.yaml << 'EOF'
${readmeReleaseWorkspace()}EOF
`;
}

function evidence(output: string): string {
  const lines = output.split("\n");
  const hits = lines.filter(
    (line) => line.includes("gyp") || line.includes("ssh2") || line.includes("ERR") || line.includes("make"),
  );
  return [...hits, ...lines.slice(-30)].join("\n");
}

async function coldInstall(pnpmVersion: string, packed: string): Promise<void> {
  const base = createTempDir("trio-cold-");
  const store = sharedPnpmStoreDir();
  const cache = join(base, "cache");
  const bin = join(base, "bin");
  mkdirSync(cache);
  mkdirSync(bin);
  const shim = join(bin, "pnpm");
  const binary = pnpmBinary(pnpmVersion);
  writeFileSync(
    shim,
    `#!/bin/sh\nexec ${JSON.stringify(binary)} "$@" --store-dir ${JSON.stringify(store)} --config.cacheDir=${JSON.stringify(cache)}\n`,
  );
  chmodSync(shim, 0o755);
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${bin}:${pathWithoutMake()}` };
  try {
    const make = spawnSync("sh", ["-c", "command -v make"], { env, encoding: "utf8" });
    assert.notEqual(make.status, 0, `${pnpmVersion} can still see make`);
    const ran = await spawnText("sh", ["-c", installScript(packed)], {
      cwd: base,
      env,
      timeout: 600_000,
      maxBuffer: 32 * 1024 * 1024,
    });
    const output = `${ran.stdout}\n${ran.stderr}`;
    const shown = evidence(output);
    assert.equal(ran.status, 0, `${pnpmVersion}\n${shown}`);
    assert.equal(tarballInstallNoise(output), false, `${pnpmVersion}\n${shown}`);
    assert.equal(output.includes("gyp ERR"), false, `${pnpmVersion}\n${shown}`);
    assert.equal(output.includes("ERR_PNPM_EXOTIC_SUBDEP"), false, pnpmVersion);
    const runner = join(base, "runner");
    assert.equal(readFileSync(join(runner, "pnpm-workspace.yaml"), "utf8"), readmeReleaseWorkspace());
    const entry = readdirSync(join(runner, "node_modules/.pnpm")).find((name) => name.startsWith("ssh2@"));
    assert.equal(typeof entry, "string", `${pnpmVersion} did not install ssh2\n${shown}`);
    const loaded = spawnSync(
      process.execPath,
      ["-e", "require(process.argv[1]); console.log('ssh2-loaded')", join(runner, "node_modules/.pnpm", entry ?? "", "node_modules/ssh2")],
      { encoding: "utf8", env },
    );
    assert.equal(loaded.status, 0, `${pnpmVersion}\n${loaded.stdout ?? ""}\n${loaded.stderr ?? ""}`);
    assert.match(loaded.stdout ?? "", /ssh2-loaded/);
  } finally {
    deleteTempDir(base);
  }
}

test("a cold install of the README release step prints no gyp error", { timeout: 900_000 }, async () => {
  const packed = packRelease();
  try {
    await Promise.all(["12.29.0", "10.33.4"].map((pnpmVersion) => coldInstall(pnpmVersion, packed)));
  } finally {
    deleteTempDir(packed);
  }
});
