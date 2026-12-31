import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

type Probe = { id: string; name: string; ok: boolean; detail: string };

const packDir = resolve(process.argv[2] ?? "release");
const evidenceDir = resolve(process.argv[3] ?? packDir);
const beforePack = resolve(process.argv[4] ?? "/workspace/trio-v052-work/pack-v058");
const root = process.cwd();
const probes: Probe[] = [];

function run(command: string, args: readonly string[], env: NodeJS.ProcessEnv = process.env): { status: number; out: string } {
  const result = spawnSync(command, [...args], { cwd: root, encoding: "utf8", env, timeout: 900_000, maxBuffer: 256 * 1024 * 1024 });
  return { status: result.status ?? 1, out: String(result.stdout ?? "") + String(result.stderr ?? "") };
}

function testProbe(id: string, name: string, file: string, pattern: string): void {
  const result = run(process.execPath, ["--experimental-strip-types", "--test", "--test-name-pattern", pattern, file]);
  const passed = [...result.out.matchAll(/^\s*(?:✔|ok \d+ -) (.+)$/gm)].map((m) => m[1]!.trim()).filter((line) => !line.startsWith("#") || true);
  const failed = /^\s*(?:✖|not ok)/m.test(result.out);
  const ok = result.status === 0 && !failed && passed.length > 0;
  probes.push({ id, name, ok, detail: ok ? passed.join(" | ") : result.out.slice(-1500) });
}

function genericNames(): void {
  const words = ["true" + "contact", "trio-" + "demo", "real" + "check", "vib" + "ead", "common" + "wealth", "west" + "pac", "a" + "nz", "n" + "ab"];
  const pattern = new RegExp("\\b(" + words.join("|") + ")\\b", "i");
  const hits: string[] = [];
  const files = run("git", ["ls-files"]).out.split("\n").filter((file) => file !== "" && file !== "docs/bug-ledger.md");
  for (const file of files) {
    const full = join(root, file);
    if (!existsSync(full) || !statSync(full).isFile()) continue;
    const buffer = readFileSync(full);
    if (buffer.includes(0)) continue;
    const lines = buffer.toString("utf8").split("\n");
    lines.forEach((line, index) => {
      if (pattern.test(line)) hits.push(file + ":" + String(index + 1));
    });
  }
  probes.push({ id: "a", name: "generic names: no product or employer words outside docs/bug-ledger.md", ok: hits.length === 0, detail: hits.length === 0 ? "scanned " + String(files.length) + " tracked files" : hits.slice(0, 40).join(", ") });
}

function selfRequests(): void {
  const shared = journeyData === undefined ? undefined : join(journeyData, "cross-team-requests.json");
  if (shared === undefined || !existsSync(shared)) {
    probes.push({ id: "c", name: "a team never files a request to itself", ok: false, detail: "the journey did not save cross-team-requests.json" });
    return;
  }
  const records = JSON.parse(readFileSync(shared, "utf8")) as { sourceTeam: string; ownerTeam: string }[];
  const self = records.filter((record) => record.sourceTeam === record.ownerTeam);
  probes.push({ id: "c", name: "a team never files a request to itself", ok: records.length > 0 && self.length === 0, detail: String(records.length) + " requests, " + String(self.length) + " to self" });
}

function packageModes(): void {
  const runtime = readdirSync(packDir).find((name) => /^trio-runtime-[0-9].*\.tgz$/.test(name));
  if (runtime === undefined) {
    probes.push({ id: "f", name: "package file modes match git", ok: false, detail: "no trio-runtime tarball in " + packDir });
    return;
  }
  const listing = run("tar", ["-tvzf", join(packDir, runtime)]).out.split("\n").filter((line) => line !== "");
  const gitModes = new Map<string, string>();
  for (const line of run("git", ["ls-files", "-s"]).out.split("\n")) {
    const match = /^(\d+) [0-9a-f]+ \d+\t(.+)$/.exec(line);
    if (match !== null) gitModes.set(match[2]!, match[1]!);
  }
  const problems: string[] = [];
  const checked: string[] = [];
  for (const line of listing) {
    const parts = line.trim().split(/\s+/);
    const mode = parts[0]!;
    const path = parts.slice(5).join(" ").replace(/^package\//, "");
    if (mode.startsWith("d")) continue;
    const gitMode = gitModes.get(path) ?? gitModes.get("template/app/" + path);
    if (gitMode === undefined) continue;
    const executable = mode.slice(3, 4) === "x" || mode.slice(6, 7) === "x" || mode.slice(9, 10) === "x";
    const wantExecutable = gitMode === "100755";
    checked.push(path + " " + mode);
    if (executable !== wantExecutable) problems.push(path + " tarball " + mode + " git " + gitMode);
  }
  const deploy = ["deploy/aws/check.sh", "deploy/aws/install-tools.sh", "deploy/aws/trio-deploy.sh"].map((name) => checked.find((entry) => entry.startsWith(name + " ")) ?? name + " not found");
  probes.push({ id: "f", name: "package file modes match git", ok: problems.length === 0 && checked.length > 0, detail: (problems.length === 0 ? "checked " + String(checked.length) + " files; " : problems.join("; ") + "; ") + deploy.join("; ") });
}

let journeyData: string | undefined;

function journey(): void {
  const result = run(process.execPath, ["--experimental-strip-types", "scripts/rehearsal-journey.ts", packDir, "--keep"]);
  const ok = result.status === 0 && result.out.includes("JOURNEY PASS");
  const kept = /kept (\S+) (\S+)/.exec(result.out);
  if (kept !== null) journeyData = join(kept[2]!, "data");
  probes.push({ id: "g", name: "live-layout journey for every team, with receiving teams landing commits", ok, detail: result.out.split("\n").filter((line) => /^(PASS|FAIL|INFO web repo|JOURNEY)/.test(line)).join("\n") });
  selfRequests();
  if (kept !== null) {
    run(process.env.TRIO_DOCKER ?? "/workspace/trio-v052-work/bin/docker", ["rm", "-f", kept[1]!]);
    spawnSync("sh", ["-c", "chmod -R u+rwX " + kept[2]! + " 2>/dev/null; rm -rf " + kept[2]!]);
  }
}

function beforeCase(): void {
  const result = run(process.execPath, ["--experimental-strip-types", "scripts/rehearsal-journey.ts", "--before", beforePack]);
  const ok = result.status === 0 && result.out.includes("BEFORE CASE PASS");
  probes.push({ id: "before", name: "v0.5.8 before case: shell goal after the charter returns 400 ENOENT on /opt/trio/products/api/.trio-delivery", ok, detail: result.out.split("\n").filter((line) => /^(PASS|FAIL|BEFORE)/.test(line)).join("\n") });
}

mkdirSync(evidenceDir, { recursive: true });
genericNames();
testProbe("b", "a missing route not named after any team stops after 1 attempt", "platform/workspace/tests/issue-286-cross-team.test.ts", "missing backend routes not named after teams");
testProbe("d", "a docs-only team gets no page or nav requests", "platform/workspace/tests/issue-286-cross-team.test.ts", "non-page team");
testProbe("h", "a hand edit to the generated gate script with a recomputed stamp is stopped", "platform/workspace/tests/issue-289-generated-gate-files.test.ts", "recomputed stamp");
testProbe("i", "a gate script generated for a different stack is stopped", "platform/workspace/tests/issue-289-generated-gate-files.test.ts", "different stack");
testProbe("j", "dry-run chat ignores plan cards from earlier chat history", "platform/workspace/tests/issue-288-readonly-chat.test.ts", "an old plan card does not pass");
testProbe("e", "malformed shared state fails closed", "platform/workspace/tests/issue-286-cross-team.test.ts", "malformed cross-team-requests.json fails closed");
packageModes();
journey();
beforeCase();
testProbe("faults", "fault tests for missing, read-only and empty folders", "platform/workspace/tests/issue-289-fault-folders.test.ts", "#289");
testProbe("smoke", "post-deploy smoke restores the pre-deploy backup on failure", "deploy/aws/post-deploy-smoke.test.mjs", "post-deploy smoke");

const ok = probes.every((probe) => probe.ok);
const head = run("git", ["rev-parse", "HEAD"]).out.trim();
const packs = readdirSync(packDir).filter((name) => name.endsWith(".tgz")).sort().map((name) => {
  const sha = run("sha256sum", [join(packDir, name)]).out.split(" ")[0];
  return { name, sha256: sha };
});
const evidence = {
  result: ok ? "PASS" : "FAIL",
  commit: head,
  generatedAt: new Date().toISOString(),
  packs,
  notes: [
    "The rehearsal runs the packed release in a container built from the packed template/app/deploy/portal.Dockerfile, with the config root mounted read-only, products/web and products/api absent, a writable data dir, and each team's web checkout pre-cloned under the data dir, as on the live host.",
    "The rehearsal sets TRIO_BUILDER_DRIVER=tool-loop against a deterministic stub model. The live portal image sets TRIO_BUILDER_DRIVER=opencode, so the builder driver itself is not exercised by the rehearsal.",
    "Throwaway product repos are seeded with Trio's own starter generator (generateWorkspaceProducts).",
  ],
  probes,
};
writeFileSync(join(evidenceDir, "release-gate-evidence.json"), JSON.stringify(evidence, null, 2) + "\n");
const summary = [
  "Release gate: " + evidence.result,
  "Commit: " + head,
  ...packs.map((pack) => pack.name + " sha256 " + String(pack.sha256)),
  ...evidence.notes.map((note) => "Note: " + note),
  ...probes.map((probe) => (probe.ok ? "PASS " : "FAIL ") + "(" + probe.id + ") " + probe.name + "\n  " + probe.detail.replaceAll("\n", "\n  ")),
  "",
].join("\n");
writeFileSync(join(evidenceDir, "release-gate-evidence.txt"), summary);
console.log(summary);
if (!ok) {
  console.error("Fix: the release gate failed. Do not tag or publish this release.");
  process.exit(1);
}
