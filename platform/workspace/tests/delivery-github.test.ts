import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";

import { closeDeliveryWithRecordedReason, runEngineer } from "../src/delivery.ts";
import "./fixture-browser-checkers.ts";

process.env.TRIO_BUILDER_DRIVER = "tool-loop";

function git(cwd: string, ...args: string[]): string {
  const identity = ["-c", "user.name=seed", "-c", "user.email=seed@localhost"];
  return execFileSync("git", [...identity, ...args], { cwd, encoding: "utf8" }).trim();
}

function repository(dir: string, files: Record<string, string>): void {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-b", "main");
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  git(dir, "add", ".");
  git(dir, "commit", "-m", "seed");
}

// The second `pr create` answers the way gh does when the branch already has a pull request.
const forge = `#!/bin/sh
if [ "$1 $2" = "issue create" ]; then echo https://github.com/example/shop/issues/1; exit 0; fi
if [ "$1 $2" = "pr list" ]; then echo '[]'; exit 0; fi
if [ "$1 $2" = "pr close" ]; then exit 0; fi
if [ -f "$0.opened" ]; then
  echo 'a pull request for branch "x" into branch "main" already exists:' >&2
  echo https://github.com/example/shop/pull/2 >&2
  exit 1
fi
touch "$0.opened"
echo https://github.com/example/shop/pull/2
`;

test("GitHub delivery pushes to the target repository from its own checkout, never the workspace", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "trio-delivery-github-"));
  const saved = { ...process.env };
  try {
    const remotes = join(scratch, "remotes");
    const remote = join(remotes, "example/shop.git");
    repository(join(scratch, "seed"), {
      Dockerfile: "FROM scratch\nUSER 65534\nHEALTHCHECK CMD true\nCMD [\"true\"]\n",
      "tests/app.test.ts": "export {};\n",
      "package.json": `${JSON.stringify({ scripts: { test: "node --test" } })}\n`,
    });
    git(scratch, "clone", "--bare", join(scratch, "seed"), remote);
    const workspace = join(scratch, "workspace");
    repository(workspace, { "trio.config.yaml": "app: demo\n" });
    const workspaceHead = git(workspace, "rev-parse", "HEAD");

    const bin = join(scratch, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "gh"), forge);
    chmodSync(join(bin, "gh"), 0o755);
    Object.assign(process.env, {
      PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
      GITHUB_TOKEN: "stand-in",
      TRIO_DELIVERY_MODE: "github",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: `url.file://${remotes}/.insteadOf`,
      GIT_CONFIG_VALUE_0: "https://github.com/",
    });

    const input = {
      team: "team-a",
      title: "Add a receipt note",
      repos: [{ name: "shop", repo: "example/shop", defaultBranch: "main" }],
      targetRoot: workspace,
      teamDir: join(scratch, "data/teams/team-a"),
    };
    const first = await runEngineer(input);
    assert.deepEqual(first.checks.filter((check) => !check.ok), []);
    assert.equal(first.pullUrl, "https://github.com/example/shop/pull/2");
    assert.equal(git(remote, "rev-parse", first.branch), first.commit);
    assert.equal(git(remote, "rev-parse", `${first.branch}~1`), git(remote, "rev-parse", "main"));

    const refused = await runEngineer(input);
    assert.equal(refused.checks.some((check) => check.name === "overlapping-delivery" && !check.ok), true);
    const closed = closeDeliveryWithRecordedReason({ teamDir: input.teamDir, pullUrl: first.pullUrl, reason: "replaced by a new delivery", goal: input.title });
    assert.equal(closed.ok, true, closed.detail);

    const retried = await runEngineer(input);
    assert.deepEqual(retried.checks.filter((check) => !check.ok), []);
    assert.equal(retried.pullUrl, "https://github.com/example/shop/pull/2");
    assert.equal(git(remote, "rev-parse", retried.branch), retried.commit);

    assert.equal(git(workspace, "rev-parse", "--abbrev-ref", "HEAD"), "main");
    assert.equal(git(workspace, "rev-parse", "HEAD"), workspaceHead);
    assert.equal(existsSync(join(workspace, ".trio-delivery")), false);

    const closedRetry = closeDeliveryWithRecordedReason({ teamDir: input.teamDir, pullUrl: retried.pullUrl, reason: "test delivery finished", goal: input.title });
    assert.equal(closedRetry.ok, true, closedRetry.detail);

    const missing = await runEngineer({ ...input, repos: [{ name: "gone", repo: "example/gone", defaultBranch: "main" }] });
    assert.equal(missing.checks.some((check) => check.name === "github-branch" && !check.ok), true);
    assert.equal(missing.checks.some((check) => check.name === "github-push"), false);
  } finally {
    process.env = saved;
    rmSync(scratch, { recursive: true, force: true });
  }
});
