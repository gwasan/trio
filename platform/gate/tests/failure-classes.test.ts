import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createTempDir } from "../src/temp-dir.ts";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { pathOwnershipProblems, preparePathOwnership } from "../../workspace/src/path-ownership.ts";
import { loadRepoPathOwnership } from "../../workspace/src/config.ts";
import { proofProblems } from "../../workspace/src/delivery-proof.ts";
import { classifyGateFailure, premiseReport, repeatedApproach } from "../../workspace/src/premise.ts";
import { classifyIntent } from "../../workspace/src/intent.ts";

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "user.name=seed", "-c", "user.email=seed@localhost", ...args], { cwd, encoding: "utf8" }).trim();

const write = (root: string, rel: string, text: string): void => {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};

export const recordedFailureClasses = [
  {
    id: "path-ownership",
    origin: "issue 293 and the recorded rebuild where a builder edited another team's nav and page",
    recorded: "Fix: apps/web/app/orders/nav.ts is outside team payments's owned paths (owned by orders).",
  },
  {
    id: "missing-checkout",
    origin: "issue 288 first chat failed with ENOENT mkdir on a product checkout that was not present",
    recorded: "ENOENT: no such file or directory, mkdir '/opt/trio/products/api/.trio-delivery'",
  },
  {
    id: "plan-message",
    origin: "issue 289 and issue 291 smoke message Plan the product shell was not treated as a build request",
    recorded: "Plan the product shell and the pages for every team.",
  },
  {
    id: "proof-missing",
    origin: "issue 294 a delivery must not merge without proof from the running app for that commit",
    recorded: "Fix: no proof from the running app exists for commit aaaaaaaaaaaa.",
  },
  {
    id: "repeated-gate",
    origin: "issue 294 two attempts with the same approach failed the same ownership gate",
    recorded: "Attempt 1/3 failed and attempt 2/3 failed with the same ownership error.",
  },
  {
    id: "one-team-handoff",
    origin: "a workspace with one team failed the scripted handoff turn because there is no other team",
    recorded: "Fix: scripted turn: the handoff card is wrong, it does not offer the written handoff first.",
  },
] as const;

test("every recorded gate failure class is listed", () => {
  assert.equal(recordedFailureClasses.length >= 6, true);
  assert.equal(new Set(recordedFailureClasses.map((item) => item.id)).size, recordedFailureClasses.length);
});

test("recorded ownership failure is rejected by the ownership check", () => {
  const root = createTempDir("trio-class-owner-");
  try {
    write(root, "trio.config.yaml", "teams:\n  - payments\n  - orders\n");
    write(
      root,
      "config/teams/payments/team.yaml",
      "team: payments\ntargetRepos:\n  - name: web\n    repo: example/web\n    defaultBranch: main\n    ownedPaths:\n      - apps/web/app/payments/**\n",
    );
    write(
      root,
      "config/teams/orders/team.yaml",
      "team: orders\ntargetRepos:\n  - name: web\n    repo: example/web\n    defaultBranch: main\n    ownedPaths:\n      - apps/web/app/orders/**\n",
    );
    const repo = join(root, "repo");
    write(repo, "apps/web/app/payments/page.tsx", "export const payments = 1;\n");
    write(repo, "apps/web/app/orders/nav.ts", "export const nav = 1;\n");
    git(repo, "init", "-q", "-b", "main");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "seed");
    git(repo, "checkout", "-q", "-b", "trio/payments/change");
    preparePathOwnership(repo, loadRepoPathOwnership(root, "payments", "example/web"));
    write(repo, "apps/web/app/orders/nav.ts", "export const nav = 2;\n");
    const problems = pathOwnershipProblems(repo, undefined, "payments");
    assert.equal(problems.some((line) => line.includes("apps/web/app/orders/nav.ts") && line.includes("owned paths")), true, problems.join("\n"));
    assert.equal(classifyGateFailure(recordedFailureClasses[0].recorded), "path-ownership");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("recorded missing proof blocks merge for that commit", () => {
  const teamDir = createTempDir("trio-class-proof-");
  try {
    const problems = proofProblems({ teamDir, commit: "a".repeat(40), criteria: ["The home page is shown"] });
    assert.equal(problems.some((line) => line.includes("no proof from the running app")), true, problems.join("\n"));
  } finally {
    rmSync(teamDir, { recursive: true, force: true });
  }
});

test("recorded repeated gate failure is the same class and produces a premise report", () => {
  const first = classifyGateFailure("Fix: apps/web/app/orders/nav.ts is outside team payments's owned paths (owned by orders).");
  const second = classifyGateFailure("Fix: apps/web/app/orders/page.tsx is outside team payments's owned paths (owned by orders).");
  assert.equal(repeatedApproach({ failureClass: first, signature: "nav" }, { failureClass: second, signature: "page" }), true);
  const report = premiseReport(first, recordedFailureClasses[0].recorded);
  assert.match(report, /Premise:/);
  assert.match(report, /Alternatives:/);
});

test("recorded plan wording is classified as a product goal", () => {
  const intent = classifyIntent("Plan the product shell and the pages for every team.", ["payments"]);
  assert.notEqual(intent.kind, "chat");
});

test("recorded unsurfaced cross-team request is delivered to the owning team", async () => {
  const { surfaceIncomingRequests } = await import("../../workspace/src/cross-team-dependency.ts");
  const dataDir = createTempDir("trio-class-request-");
  try {
    writeFileSync(
      join(dataDir, "cross-team-requests.json"),
      JSON.stringify([
        {
          sourceTeam: "payments",
          ownerTeam: "orders",
          contract: "apps/web/app/orders/nav.ts",
          message: "please add the nav entry",
          surfaced: null,
          done: null,
        },
      ]),
    );
    const incoming = surfaceIncomingRequests(dataDir, "orders");
    assert.equal(incoming.length, 1);
    assert.equal(incoming[0]?.ownerTeam, "orders");
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});
