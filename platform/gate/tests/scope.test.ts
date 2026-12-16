import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { areaForPath } from "../src/areas.ts";
import { approvalsFromReviews, reviewsFromPages, runScopeCheck } from "../src/check-scope-cli.ts";
import { checkScope, identityFromGithub, type OwnedIdentity } from "../src/check-scope.ts";
import { createTempDir, deleteTempDir } from "../src/temp-dir.ts";
import { repoRoot } from "../src/repo-root.ts";
import { configuredTeams } from "../src/teams.ts";

const alice: OwnedIdentity = { kind: "user", login: "alice", owns: ["payments"] };
const bob: OwnedIdentity = { kind: "user", login: "bob", owns: ["orders"] };
const gwasan: OwnedIdentity = { kind: "user", login: "gwasan", owns: "all" };
const ordersApp: OwnedIdentity = { kind: "github_app", slug: "trio-agents", owns: ["orders"] };

const both = ["apps/payments/api/src/index.ts", "apps/orders/api/src/internal.ts"];

test("approved teams come from configuration", () => {
  const source = readFileSync(new URL("../src/teams.ts", import.meta.url), "utf8");
  assert.equal(source.includes("REQUIRED_TEAMS"), false);
  assert.deepEqual(configuredTeams(repoRoot(import.meta.url)), [
    "accounts",
    "catalog",
    "orders",
    "payments",
    "support",
  ]);
});

test("the platform design spec is a platform path", () => {
  const result = checkScope({
    files: ["specs/platform/2026-12-16-prototype-design.md", "platform/gate/src/areas.ts"],
    author: alice,
    approvals: [],
    identities: [alice],
  });
  assert.equal(result.ok, true, result.ok ? "" : result.message);
  const stray = checkScope({
    files: ["specs/billing/note.md"],
    author: alice,
    approvals: [],
    identities: [alice],
  });
  assert.equal(stray.ok, false);
});

test("a changed path with a parent segment is rejected", () => {
  const platformEscape = checkScope({
    files: ["specs/platform/../orders/x.md"],
    author: alice,
    approvals: [],
    identities: [alice],
  });
  assert.equal(platformEscape.ok, false);
  if (!platformEscape.ok) assert.match(platformEscape.message, /\.\./);
  const teamEscape = checkScope({
    files: ["apps/payments/api/../orders/secret.ts"],
    author: alice,
    approvals: [],
    identities: [alice],
  });
  assert.equal(teamEscape.ok, false);
  if (!teamEscape.ok) assert.match(teamEscape.message, /\.\./);
});

test("one team needs no extra approval", () => {
  const result = checkScope({
    files: ["apps/payments/api/src/index.ts", "platform/portal/src/server.ts"],
    author: alice,
    approvals: [],
    identities: [alice, bob],
  });
  assert.equal(result.ok, true);
});

test("two teams fail without the second owner's approval and pass with it", () => {
  const missing = checkScope({
    files: both,
    author: alice,
    approvals: [],
    identities: [alice, bob],
  });
  assert.equal(missing.ok, false);
  if (missing.ok) return;
  assert.match(missing.message, /orders/);
  assert.match(missing.message, /@bob/);
  assert.match(missing.message, /Fix: get an approval/);

  const authorOnly = checkScope({
    files: both,
    author: alice,
    approvals: [alice],
    identities: [alice, bob],
  });
  assert.equal(authorOnly.ok, false);

  const approved = checkScope({
    files: both,
    author: alice,
    approvals: [bob],
    identities: [alice, bob],
  });
  assert.equal(approved.ok, true);
});

test("a configured GitHub App can approve for a team it owns", () => {
  const app = identityFromGithub("trio-agents[bot]", "Bot");
  assert.deepEqual(app, { kind: "github_app", slug: "trio-agents" });
  const result = checkScope({
    files: both,
    author: alice,
    approvals: [app],
    identities: [alice, ordersApp],
  });
  assert.equal(result.ok, true);
});

test("the placeholder owner of every team can change every team", () => {
  const result = checkScope({
    files: both,
    author: gwasan,
    approvals: [],
    identities: [gwasan],
  });
  assert.equal(result.ok, true);
});

test("an author who owns nothing needs each team's owner", () => {
  const author = identityFromGithub("cursor[bot]", "Bot");
  const missing = checkScope({
    files: both,
    author,
    approvals: [],
    identities: [gwasan],
  });
  assert.equal(missing.ok, false);
  const approved = checkScope({
    files: both,
    author,
    approvals: [gwasan],
    identities: [gwasan],
  });
  assert.equal(approved.ok, true);
});

const head = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const older = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

test("an approval on an older commit does not count", () => {
  const approvals = approvalsFromReviews(
    [
      {
        user: { login: "bob", type: "User" },
        state: "APPROVED",
        submitted_at: "2026-12-16T03:00:00Z",
        commit_id: older,
      },
    ],
    head,
  );
  assert.deepEqual(approvals, []);
});

test("a review on an older commit does not replace an approval on the head", () => {
  const approvals = approvalsFromReviews(
    [
      {
        user: { login: "bob", type: "User" },
        state: "APPROVED",
        submitted_at: "2026-12-16T01:00:00Z",
        commit_id: head,
      },
      {
        user: { login: "bob", type: "User" },
        state: "CHANGES_REQUESTED",
        submitted_at: "2026-12-16T02:00:00Z",
        commit_id: older,
      },
    ],
    head,
  );
  assert.deepEqual(approvals, [{ kind: "user", login: "bob" }]);
});

test("review pages are flattened before the latest state is kept", () => {
  const approvals = approvalsFromReviews(
    reviewsFromPages([
      [{ user: { login: "bob", type: "User" }, state: "APPROVED", submitted_at: "2026-12-16T00:00:00Z", commit_id: head }],
      [
        {
          user: { login: "bob", type: "User" },
          state: "CHANGES_REQUESTED",
          submitted_at: "2026-12-16T01:00:00Z",
          commit_id: head,
        },
      ],
    ]),
    head,
  );
  assert.deepEqual(approvals, []);
});

test("platform prefixes keep a trailing-slash boundary and do not follow parent segments", () => {
  assert.deepEqual(areaForPath("specs/platform/x.md"), { kind: "platform" });
  assert.deepEqual(areaForPath("specs/platformx/x.md"), { kind: "unknown", file: "specs/platformx/x.md" });
  assert.deepEqual(areaForPath("specs/platform"), { kind: "unknown", file: "specs/platform" });
  assert.deepEqual(areaForPath("apps/orders/api/platform/x.ts"), { kind: "team", team: "orders" });
  assert.deepEqual(areaForPath("specs/orders/x.md"), { kind: "team", team: "orders" });
  assert.deepEqual(areaForPath("specs/platform/../orders/x.md"), {
    kind: "unknown",
    file: "specs/platform/../orders/x.md",
  });
});

test("a parent segment is rejected", () => {
  const escaped = "specs/orders/../platform/note.md";
  assert.deepEqual(areaForPath(escaped), { kind: "unknown", file: escaped });
  assert.deepEqual(areaForPath("specs\\orders\\..\\platform\\note.md"), { kind: "unknown", file: escaped });
  const scope = checkScope({
    files: [escaped],
    author: gwasan,
    approvals: [],
    identities: [gwasan],
  });
  assert.equal(scope.ok, false);
  if (scope.ok) return;
  assert.match(scope.message, /specs\/orders\/\.\.\/platform\/note\.md/);
});

test("the platform spec is a platform path and a stray specs folder is not", () => {
  const spec = checkScope({
    files: ["specs/platform/2026-12-16-prototype-design.md", "spikes/runtime/src/chief/runtime.ts"],
    author: gwasan,
    approvals: [],
    identities: [gwasan],
  });
  assert.equal(spec.ok, true);

  const stray = checkScope({
    files: ["specs/billing/secret.md"],
    author: gwasan,
    approvals: [],
    identities: [gwasan],
  });
  assert.equal(stray.ok, false);
  if (stray.ok) return;
  assert.match(stray.message, /specs\/billing\/secret\.md/);
});

test("a later request-changes review replaces an approval", () => {
  const approvals = approvalsFromReviews(
    [
      { user: { login: "bob", type: "User" }, state: "APPROVED", submitted_at: "2026-12-16T00:00:00Z", commit_id: head },
      {
        user: { login: "bob", type: "User" },
        state: "CHANGES_REQUESTED",
        submitted_at: "2026-12-16T01:00:00Z",
        commit_id: head,
      },
    ],
    head,
  );
  assert.deepEqual(approvals, []);
});

function git(dir: string, args: string[]): string {
  return execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
}

test("the scope check reads git diff when there is no pull request", () => {
  const dir = createTempDir("trio-scope-diff-");
  try {
    mkdirSync(join(dir, "config"), { recursive: true });
    writeFileSync(
      join(dir, "config/base.yaml"),
      "identities:\n  - { kind: user, login: local, owns: all }\n",
    );
    mkdirSync(join(dir, "apps/payments/api/src"), { recursive: true });
    writeFileSync(join(dir, "apps/payments/api/src/a.ts"), "export const n = 1;\n");
    git(dir, ["init", "-q", "-b", "main"]);
    git(dir, ["add", "-A"]);
    git(dir, ["-c", "user.name=trio", "-c", "user.email=trio@trio.local", "commit", "-q", "-m", "base"]);
    const base = git(dir, ["rev-parse", "HEAD"]);
    writeFileSync(join(dir, "apps/payments/api/src/a.ts"), "export const n = 2;\n");
    git(dir, ["add", "-A"]);
    git(dir, ["-c", "user.name=trio", "-c", "user.email=trio@trio.local", "commit", "-q", "-m", "payments"]);
    const payments = git(dir, ["rev-parse", "HEAD"]);
    assert.deepEqual(runScopeCheck(dir, { BASE_SHA: base, HEAD_SHA: payments }), []);
    mkdirSync(join(dir, "specs/billing"), { recursive: true });
    writeFileSync(join(dir, "specs/billing/note.md"), "outside\n");
    git(dir, ["add", "-A"]);
    git(dir, ["-c", "user.name=trio", "-c", "user.email=trio@trio.local", "commit", "-q", "-m", "stray"]);
    const problems = runScopeCheck(dir, { BASE_SHA: payments, HEAD_SHA: "HEAD" }).join("\n");
    assert.match(problems, /specs\/billing\/note\.md/);
    assert.equal(problems.includes("pull request reviews"), false);
  } finally {
    deleteTempDir(dir);
  }
});
