import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const repo = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const buildUrl = pathToFileURL(join(repo, "scripts/build-dist.js")).href;

function build(outDir: string): Promise<{ status: number; stderr: string }> {
  const code = `import { buildDist } from ${JSON.stringify(buildUrl)};\nbuildDist(${JSON.stringify(outDir)});\n`;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", code], { cwd: repo });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on("close", (status) => resolve({ status: status ?? 1, stderr }));
  });
}

test("parallel dist builds do not share a staging directory", async () => {
  const root = mkdtempSync(join(tmpdir(), "trio-dist-test-"));
  const out = join(root, "dist");
  const file = join(out, "platform/gate/src/is-main.js");
  let stop = false;
  let gap = false;
  const watch = (async () => {
    const start = Date.now();
    while (!existsSync(file)) {
      if (stop || Date.now() - start > 30_000) return;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    while (!stop) {
      if (!existsSync(file)) gap = true;
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    if (!existsSync(file)) gap = true;
  })();
  try {
    const results = await Promise.all([build(out), build(out)]);
    stop = true;
    await watch;
    for (const result of results) {
      assert.equal(result.status, 0, result.stderr);
      assert.doesNotMatch(result.stderr, /ENOENT/);
      assert.doesNotMatch(result.stderr, /\.next/);
    }
    assert.equal(gap, false);
    assert.equal(existsSync(join(out, "packages/cli/src/check.js")), true);
    assert.equal(existsSync(join(out, "spikes/runtime/src/config-error.js")), true);
    assert.equal(existsSync(file), true);
    assert.equal(existsSync(`${out}.next`), false);
    assert.equal(existsSync(`${out}.lock`), false);
    assert.equal(existsSync(`${out}.publish-${process.pid}`), false);
  } finally {
    stop = true;
    rmSync(root, { recursive: true, force: true });
    rmSync(`${out}.next`, { recursive: true, force: true });
    rmSync(`${out}.lock`, { force: true });
    rmSync(`${out}.publish-${process.pid}`, { recursive: true, force: true });
  }
});

test("pack stamp skips dist publish scratch directories", () => {
  const pack = readFileSync(join(repo, "scripts/pack-release.ts"), "utf8");
  assert.match(pack, /name\.startsWith\("dist\.publish-"\)/);
  assert.match(pack, /error\.code === "ENOENT"/);
});

test("concurrent packs do not race on dist publish temp files", async () => {
  const built = spawnSync(process.execPath, ["scripts/build-dist.js"], { cwd: repo, encoding: "utf8" });
  assert.equal(built.status, 0, built.stderr);
  const dirs = [0, 1, 2, 3].map(() => mkdtempSync(join(tmpdir(), "trio-pack-race-")));
  try {
    const results = await Promise.all(
      dirs.map(
        (dir) =>
          new Promise<{ status: number; output: string }>((resolve) => {
            const child = spawn("pnpm", ["pack", "--pack-destination", dir], { cwd: repo });
            let output = "";
            child.stdout.on("data", (chunk: Buffer) => {
              output += chunk.toString();
            });
            child.stderr.on("data", (chunk: Buffer) => {
              output += chunk.toString();
            });
            child.on("close", (status) => resolve({ status: status ?? 1, output }));
          }),
      ),
    );
    for (const result of results) {
      assert.equal(result.status, 0, result.output);
    }
  } finally {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  }
});

test("pack-release produces byte-identical archives across different umask, timestamps, and TMPDIR", { timeout: 300_000 }, async () => {
  const scratch = mkdtempSync(join(tmpdir(), "trio-pack-det-"));
  const out1 = join(scratch, "out1");
  const out2 = join(scratch, "out2");
  const tmp1 = join(scratch, "tmp1");
  const tmp2 = join(scratch, "tmp2");
  try {
    const packOnce = (outDir: string, tmpDir: string, mask: string) =>
      spawnSync(
        "sh",
        ["-c", `umask ${mask} && mkdir -p "$1" && exec "$2" --experimental-strip-types scripts/pack-release.ts "$3"`, "--", tmpDir, process.execPath, outDir],
        {
          cwd: repo,
          encoding: "utf8",
          timeout: 240_000,
          env: { ...process.env, TMPDIR: tmpDir, TRIO_PACK_LOCKED: "0" },
        },
      );
    const first = packOnce(out1, tmp1, "0022");
    assert.equal(first.status, 0, String(first.stdout) + String(first.stderr));
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const second = packOnce(out2, tmp2, "0077");
    assert.equal(second.status, 0, String(second.stdout) + String(second.stderr));
    const version = (JSON.parse(readFileSync(join(repo, "package.json"), "utf8")) as { version: string }).version;
    for (const name of [`trio-${version}.tgz`, `trio-gate-${version}.tgz`, `trio-runtime-${version}.tgz`]) {
      const a = readFileSync(join(out1, name));
      const b = readFileSync(join(out2, name));
      assert.equal(a.equals(b), true, `archive ${name} differed across umask/timestamp/TMPDIR`);
      assert.equal(a[3], 0, `${name} gzip header flags must be 0`);
      assert.equal(a.readUInt32LE(4), 0, `${name} gzip header mtime must be 0`);
      assert.equal(a[9], 3, `${name} gzip header OS byte must be fixed`);
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
