import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const packDir = resolve(process.argv[2] ?? "release");
const beforePack = resolve(process.argv[3] ?? "/workspace/trio-v052-work/pack-v058");
const root = process.cwd();

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

function exec(command: string, args: readonly string[]): string {
  const result = spawnSync(command, [...args], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  if (result.status !== 0) fail("Fix: " + command + " " + args.join(" ") + " failed.\n" + String(result.stderr ?? "") + String(result.stdout ?? ""));
  return String(result.stdout ?? "").trim();
}

const version = (JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string }).version;
const tag = "v" + version;
if (exec("git", ["status", "--porcelain"]) !== "") fail("Fix: the working tree is not clean. Commit or remove changes before releasing.");
const head = exec("git", ["rev-parse", "HEAD"]);
exec("git", ["fetch", "origin", "main"]);
const onMain = spawnSync("git", ["merge-base", "--is-ancestor", head, "origin/main"], { cwd: root });
if (onMain.status !== 0) fail("Fix: commit " + head + " is not on origin/main. Merge the release before tagging.");
if (exec("git", ["tag", "--list", tag]) !== "" || exec("git", ["ls-remote", "--tags", "origin", "refs/tags/" + tag]) !== "") fail("Fix: tag " + tag + " already exists.");

const tarballs = ["trio-" + version + ".tgz", "trio-runtime-" + version + ".tgz", "trio-gate-" + version + ".tgz"].map((name) => join(packDir, name));
for (const file of tarballs) if (!existsSync(file)) fail("Fix: " + file + " is missing.");

const gate = spawnSync(process.execPath, ["--experimental-strip-types", "scripts/release-gate.ts", packDir, packDir, beforePack], { cwd: root, stdio: "inherit", env: process.env });
if (gate.status !== 0) fail("Fix: the release gate failed. Tag " + tag + " was not created and nothing was published.");

const evidenceJson = join(packDir, "release-gate-evidence.json");
const evidenceText = join(packDir, "release-gate-evidence.txt");
const evidence = JSON.parse(readFileSync(evidenceJson, "utf8")) as { result: string; commit: string; packs: { name: string; sha256: string }[] };
if (evidence.result !== "PASS" || evidence.commit !== head) fail("Fix: the release gate evidence does not match commit " + head + ". Nothing was tagged.");
for (const file of tarballs) {
  const name = file.slice(file.lastIndexOf("/") + 1);
  const sha = createHash("sha256").update(readFileSync(file)).digest("hex");
  if (!evidence.packs.some((pack) => pack.name === name && pack.sha256 === sha)) fail("Fix: " + name + " changed after the release gate. Nothing was tagged.");
}

exec("git", ["tag", "-a", tag, "-m", "Release " + tag, head]);
exec("git", ["push", "origin", "refs/tags/" + tag]);
exec("gh", ["release", "create", tag, ...tarballs, evidenceJson, evidenceText, "--title", tag, "--notes", "Tarballs for trio, @trio/runtime, and @trio/gate. Install the CLI with the release asset URL or github:gwasan/trio#" + tag + ". Install the agent runtime from trio-runtime-" + version + ".tgz. This release does not publish to npm."]);
console.log("Released " + tag + " with release gate evidence.");
