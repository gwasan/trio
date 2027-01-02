import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { loadTeamScope, ownerOfPath, scopePlanOptions } from "../src/cross-team-dependency.ts";
import { pathOwnershipProblems } from "../src/path-ownership.ts";

const write = (root: string, rel: string, text: string): void => {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "user.name=seed", "-c", "user.email=seed@localhost", ...args], { cwd, encoding: "utf8" }).trim();

const stale = {
  version: 1,
  repo: "example/web",
  teams: [
    { team: "architecture", paths: ["apps/web/app/architecture/**"] },
    { team: "claim-verification", paths: ["apps/web/app/claim-verification/**"] },
    { team: "contact-registry", paths: ["apps/web/app/contact-registry/**"] },
    { team: "platform-reliability", paths: ["apps/web/app/platform-reliability/**"] },
    { team: "scam-intelligence", paths: ["apps/web/app/scam-intelligence/**"] },
  ],
  sharedPaths: [
    { path: "apps/web/app/layout.tsx", owner: "platform-reliability" },
    { path: ".trio/**", owner: "platform-reliability" },
  ],
};

function teamYaml(paths: readonly string[]): string {
  return ["targetRepos:", "  - name: web", "    repo: example/web", "    defaultBranch: main", "    ownedPaths:", ...paths.map((p) => '      - "' + p + '"'), ""].join("\n");
}

test("a stale five-owner file with one configured team leaves every path with that team and the plan buildable", () => {
  const root = mkdtempSync(join(tmpdir(), "trio-stale-one-"));
  const saved = process.env.TRIO_TEAMS;
  try {
    delete process.env.TRIO_TEAMS;
    write(root, "trio.config.yaml", JSON.stringify({ defaultOwner: "orders", teams: ["orders"] }));
    write(root, "config/teams/orders/team.yaml", teamYaml(["**"]));
    const product = join(root, "products/web");
    write(product, ".trio/path-ownership.json", JSON.stringify(stale, null, 2));
    write(product, "apps/web/app/contact-registry/page.tsx", "export default function Page() { return null; }\n");
    const scope = loadTeamScope("orders", [root, product]);
    assert.deepEqual(scope.teams.map((team) => team.team), ["orders"]);
    for (const file of ["apps/web/app/contact-registry/page.tsx", "apps/web/app/layout.tsx", "apps/web/app/scam-intelligence/nav.ts", ".trio/path-ownership.json"]) {
      assert.equal(ownerOfPath(scope, file), "orders", file);
    }
    const options = [
      { id: "approve-build", label: "Full product shell", paths: ["apps/web/app/layout.tsx", "apps/web/app/contact-registry/page.tsx"] },
      { id: "hold", label: "Hold for now" },
    ];
    const scoped = scopePlanOptions(scope, options, ["apps/web/app/layout.tsx", "apps/web/app/contact-registry/page.tsx"]);
    assert.equal(scoped.kept.some((option) => option.id === "approve-build"), true);
    assert.deepEqual(scoped.dependencies, []);

    git(product, "init", "-q", "-b", "main");
    git(product, "add", "-A");
    git(product, "commit", "-q", "-m", "base");
    git(product, "checkout", "-q", "-b", "trio/orders/abc");
    write(product, "apps/web/app/contact-registry/page.tsx", "export default function Page() { return 1; }\n");
    write(product, "apps/web/app/layout.tsx", "export default function Layout() { return null; }\n");
    write(product, ".trio/path-ownership.json", JSON.stringify({ version: 1, repo: "example/web", teams: [{ team: "orders", paths: ["**"] }], sharedPaths: [], defaultOwner: "orders" }, null, 2));
    git(product, "add", "-A");
    git(product, "commit", "-q", "-m", "change");
    process.env.TRIO_TEAMS = "orders";
    assert.deepEqual(pathOwnershipProblems(product, undefined, "orders"), []);
  } finally {
    if (saved === undefined) delete process.env.TRIO_TEAMS;
    else process.env.TRIO_TEAMS = saved;
    rmSync(root, { recursive: true, force: true });
  }
});

test("a configured second team keeps its paths, its cross-team request, and rejection of edits", () => {
  const root = mkdtempSync(join(tmpdir(), "trio-stale-two-"));
  const saved = process.env.TRIO_TEAMS;
  try {
    delete process.env.TRIO_TEAMS;
    write(root, "trio.config.yaml", JSON.stringify({ defaultOwner: "orders", teams: ["orders", "billing"] }));
    write(root, "config/teams/orders/team.yaml", teamYaml(["apps/web/app/orders/**"]));
    write(root, "config/teams/billing/team.yaml", teamYaml(["apps/web/app/billing/**"]));
    const product = join(root, "products/web");
    const ownership = {
      version: 1,
      repo: "example/web",
      teams: [
        { team: "orders", paths: ["apps/web/app/orders/**"] },
        { team: "billing", paths: ["apps/web/app/billing/**"] },
        { team: "legacy", paths: ["apps/web/app/legacy/**"] },
      ],
      sharedPaths: [],
      defaultOwner: "orders",
    };
    write(product, ".trio/path-ownership.json", JSON.stringify(ownership, null, 2));
    const scope = loadTeamScope("orders", [root, product]);
    assert.deepEqual(scope.teams.map((team) => team.team), ["billing", "orders"]);
    assert.equal(ownerOfPath(scope, "apps/web/app/billing/page.tsx"), "billing");
    assert.equal(ownerOfPath(scope, "apps/web/app/legacy/page.tsx"), "orders");
    const scoped = scopePlanOptions(scope, [{ id: "approve-build", label: "Billing page", paths: ["apps/web/app/billing/page.tsx"] }], ["apps/web/app/billing/page.tsx"]);
    assert.equal(scoped.kept.some((option) => option.id === "approve-build"), false);
    assert.match(scoped.dependencies.join("\n"), /billing/);

    git(product, "init", "-q", "-b", "main");
    git(product, "add", "-A");
    git(product, "commit", "-q", "-m", "base");
    git(product, "checkout", "-q", "-b", "trio/orders/def");
    write(product, "apps/web/app/billing/page.tsx", "export default function Page() { return null; }\n");
    git(product, "add", "-A");
    git(product, "commit", "-q", "-m", "edit billing");
    process.env.TRIO_TEAMS = "orders,billing";
    const problems = pathOwnershipProblems(product, undefined, "orders");
    assert.equal(problems.length > 0, true);
    assert.match(problems.join("\n"), /billing/);
  } finally {
    if (saved === undefined) delete process.env.TRIO_TEAMS;
    else process.env.TRIO_TEAMS = saved;
    rmSync(root, { recursive: true, force: true });
  }
});
