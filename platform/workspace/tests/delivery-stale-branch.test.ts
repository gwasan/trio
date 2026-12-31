import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";

import { runEngineer } from "../src/delivery.ts";
import "./fixture-browser-checkers.ts";

process.env.TRIO_BUILDER_DRIVER = "tool-loop";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=seed", "-c", "user.email=seed@localhost", ...args], { cwd, encoding: "utf8" }).trim();
}

test("a fresh task starts from the default branch and closes the superseded open pull request", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "trio-stale-branch-"));
  const saved = { ...process.env };
  try {
    const remotes = join(scratch, "remotes");
    const remote = join(remotes, "example/shop.git");
    const seed = join(scratch, "seed");
    mkdirSync(seed, { recursive: true });
    git(seed, "init", "-b", "main");
    writeFileSync(join(seed, "Dockerfile"), "FROM scratch\nUSER 65534\nHEALTHCHECK CMD true\nCMD [\"true\"]\n");
    mkdirSync(join(seed, "tests"));
    writeFileSync(join(seed, "tests/app.test.ts"), "export {};\n");
    writeFileSync(join(seed, "package.json"), JSON.stringify({ scripts: { test: "node --test" } }) + "\n");
    writeFileSync(join(seed, "app.txt"), "baseline\n");
    git(seed, "add", ".");
    git(seed, "commit", "-m", "seed");
    git(scratch, "clone", "--bare", seed, remote);
    const baseline = git(remote, "rev-parse", "main");
    const title = "Add a receipt note";
    const branch = "trio/team-a/" + createHash("sha256").update("team-a:" + title).digest("hex").slice(0, 12);
    const stale = join(scratch, "stale");
    git(scratch, "clone", remote, stale);
    git(stale, "checkout", "-b", branch);
    writeFileSync(join(stale, "app.txt"), "stale published attempt\n");
    git(stale, "add", ".");
    git(stale, "commit", "-m", "stale published attempt");
    git(stale, "push", "origin", branch);
    const staleCommit = git(remote, "rev-parse", branch);

    const pulls = join(scratch, "pulls.json");
    writeFileSync(pulls, JSON.stringify({ next: 4, pulls: [{ number: 3, url: "https://github.com/example/shop/pull/3", headRefName: branch, state: "open", comments: [] }] }));
    const bin = join(scratch, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "gh"), `#!/usr/bin/env node
const fs = require("node:fs");
const a = process.argv.slice(2);
const statePath = process.env.TRIO_FAKE_PULLS;
const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
const save = () => fs.writeFileSync(statePath, JSON.stringify(state));
if (a[0] === "issue" && a[1] === "list") { console.log("[]"); process.exit(0); }
if (a[0] === "issue" && a[1] === "create") { console.log("https://github.com/example/shop/issues/4"); process.exit(0); }
if (a[0] === "pr" && a[1] === "create") {
  const head = a[a.indexOf("--head") + 1];
  const number = state.next++;
  const url = "https://github.com/example/shop/pull/" + number;
  state.pulls.push({ number, url, headRefName: head, state: "open", comments: [] });
  save();
  console.log(url);
  process.exit(0);
}
if (a[0] === "pr" && a[1] === "list") {
  console.log(JSON.stringify(state.pulls.filter((pull) => pull.state === "open").map((pull) => ({ number: pull.number, url: pull.url, headRefName: pull.headRefName }))));
  process.exit(0);
}
if (a[0] === "pr" && a[1] === "close") {
  const pull = state.pulls.find((item) => item.number === Number(a[2]));
  pull.state = "closed";
  const at = a.indexOf("--comment");
  if (at >= 0) pull.comments.push(a[at + 1]);
  save();
  process.exit(0);
}
console.error("unsupported");
process.exit(1);
`);
    chmodSync(join(bin, "gh"), 0o755);
    Object.assign(process.env, {
      PATH: bin + delimiter + (saved.PATH ?? ""),
      GITHUB_TOKEN: "stand-in",
      TRIO_DELIVERY_MODE: "github",
      TRIO_FAKE_PULLS: pulls,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "url.file://" + remotes + "/.insteadOf",
      GIT_CONFIG_VALUE_0: "https://github.com/",
    });
    const delivered = await runEngineer({
      team: "team-a",
      title,
      repos: [{ name: "shop", repo: "example/shop", defaultBranch: "main" }],
      teamDir: join(scratch, "data/teams/team-a"),
    });
    assert.deepEqual(delivered.checks.filter((check) => !check.ok), []);
    assert.notEqual(delivered.branch, branch);
    assert.equal(delivered.branch, branch + "-2");
    assert.equal(git(remote, "rev-parse", delivered.branch + "~1"), baseline);
    assert.equal(git(remote, "rev-parse", branch), staleCommit);
    const state = JSON.parse(readFileSync(pulls, "utf8")) as { pulls: { number: number; state: string; comments: string[]; url: string }[] };
    const earlier = state.pulls.find((pull) => pull.number === 3);
    assert.equal(earlier?.state, "closed");
    assert.equal(earlier?.comments.some((comment) => comment.includes(delivered.pullUrl)), true);
  } finally {
    process.env = saved;
    rmSync(scratch, { recursive: true, force: true });
  }
});
