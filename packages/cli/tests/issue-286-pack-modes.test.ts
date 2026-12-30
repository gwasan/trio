import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

const repo = join(dirname(fileURLToPath(import.meta.url)), "../../..");

function archiveModes(file: string): Map<string, number> {
  const raw = gunzipSync(readFileSync(file));
  const modes = new Map<string, number>();
  const field = (offset: number, length: number): string => {
    const part = raw.subarray(offset, offset + length);
    const end = part.indexOf(0);
    return part.subarray(0, end < 0 ? part.length : end).toString("utf8");
  };
  for (let offset = 0; offset + 512 <= raw.length; ) {
    if (raw.subarray(offset, offset + 512).every((byte) => byte === 0)) break;
    const name = field(offset, 100);
    const prefix = field(offset + 345, 155);
    const size = Number.parseInt(field(offset + 124, 12).trim() || "0", 8);
    const type = raw[offset + 156];
    if (type === 0 || type === 0x30) {
      modes.set((prefix === "" ? name : prefix + "/" + name).replace(/^package\//, ""), Number.parseInt(field(offset + 100, 8).trim(), 8));
    }
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return modes;
}

test("#286 release packages store every file with the mode recorded by git, independent of checkout permissions", { timeout: 300_000 }, () => {
  const scratch = mkdtempSync(join(tmpdir(), "trio-pack-modes-"));
  try {
    const copy = join(scratch, "repo");
    const listing = execFileSync("git", ["ls-files", "-s", "-z"], { cwd: repo, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    const gitModes = new Map<string, number>();
    for (const entry of listing.split("\0")) {
      if (entry === "") continue;
      const tab = entry.indexOf("\t");
      gitModes.set(entry.slice(tab + 1), entry.slice(0, 6) === "100755" ? 0o755 : 0o644);
    }
    mkdirSync(copy);
    for (const [path, mode] of gitModes) {
      const source = join(repo, path);
      if (!existsSync(source) || !lstatSync(source).isFile()) continue;
      mkdirSync(dirname(join(copy, path)), { recursive: true });
      copyFileSync(source, join(copy, path));
      chmodSync(join(copy, path), mode);
    }
    const env = { ...process.env, GIT_AUTHOR_NAME: "seed", GIT_AUTHOR_EMAIL: "seed@localhost", GIT_COMMITTER_NAME: "seed", GIT_COMMITTER_EMAIL: "seed@localhost" };
    const git = (...args: string[]): string => execFileSync("git", ["-c", "core.fileMode=true", ...args], { cwd: copy, encoding: "utf8", env, maxBuffer: 64 * 1024 * 1024 });
    git("init", "-q", "-b", "main");
    git("add", "-A");
    git("commit", "-q", "--no-verify", "-m", "seed");
    for (const modules of ["node_modules", "spikes/runtime/node_modules"]) {
      if (existsSync(join(repo, modules))) symlinkSync(join(repo, modules), join(copy, modules));
    }
    git("config", "core.fileMode", "false");
    const scripts = ["deploy/aws/check.sh", "deploy/aws/install-tools.sh", "deploy/aws/trio-deploy.sh"];
    for (const path of [...scripts, "packages/cli/bin/trio.js", "packages/cli/bin/create-trio.js"]) chmodSync(join(copy, path), 0o600);
    chmodSync(join(copy, "README.md"), 0o755);
    chmodSync(join(copy, "deploy/aws/README.md"), 0o755);
    assert.equal(statSync(join(copy, scripts[0]!)).mode & 0o111, 0);

    const out = join(scratch, "packed");
    const tmp = join(scratch, "tmp");
    mkdirSync(tmp);
    const result = spawnSync("sh", ["-c", 'umask 077 && exec "$1" --experimental-strip-types scripts/pack-release.ts "$2"', "--", process.execPath, out], {
      cwd: copy,
      encoding: "utf8",
      timeout: 280_000,
      env: { ...env, TMPDIR: tmp, TRIO_PACK_LOCKED: "0" },
    });
    assert.equal(result.status, 0, String(result.stdout) + String(result.stderr));

    const recorded = new Map<string, number>();
    for (const entry of git("ls-files", "-s").split("\n")) {
      if (entry === "") continue;
      const tab = entry.indexOf("\t");
      recorded.set(entry.slice(tab + 1), entry.slice(0, 6) === "100755" ? 0o755 : 0o644);
    }
    const version = (JSON.parse(readFileSync(join(copy, "package.json"), "utf8")) as { version: string }).version;
    for (const kind of ["", "-runtime", "-gate"]) {
      const name = "trio" + kind + "-" + version + ".tgz";
      const modes = archiveModes(join(out, name));
      assert.ok(modes.size > 0, name);
      const mismatches: string[] = [];
      for (const [path, mode] of modes) {
        let source = path;
        if ((kind !== "" || path.startsWith("dist/")) && path.endsWith(".js") && !recorded.has(path)) {
          const base = path.slice(0, -3);
          if (path.startsWith("dist/")) source = base.slice("dist/".length) + ".ts";
          else if (kind === "-runtime" && path.startsWith("agent/")) source = "spikes/runtime/src/" + base.slice("agent/".length) + ".ts";
          else if (kind === "-runtime" && recorded.has("platform/agent-runtime/src/" + base + ".ts")) source = "platform/agent-runtime/src/" + base + ".ts";
          else if (kind === "-gate" && path.startsWith("src/")) source = "platform/gate/" + base + ".ts";
          else if (kind === "-runtime" && path.startsWith("config/")) source = "spikes/runtime/" + path;
        }
        if (kind === "-gate" && path === "requirements.txt") source = "platform/gate/requirements.txt";
        if (kind === "-runtime" && path.startsWith("config/") && !path.startsWith("config/schema/")) source = "spikes/runtime/" + path;
        const expected = recorded.get(source) ?? 0o644;
        if (mode !== expected) mismatches.push(path + ": package " + mode.toString(8) + ", git " + expected.toString(8));
      }
      assert.deepEqual(mismatches, [], name);
      if (kind === "-runtime" || kind === "") {
        for (const path of scripts) assert.equal(modes.get(path), 0o755, name + " " + path);
      }
      if (kind === "") {
        assert.equal(modes.get("packages/cli/bin/trio.js"), 0o755);
        assert.equal(modes.get("README.md"), 0o644);
      }
      if (kind === "-runtime") assert.equal(modes.get("deploy/aws/README.md"), 0o644);
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
