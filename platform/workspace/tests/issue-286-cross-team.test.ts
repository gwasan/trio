import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import type { ModelProvider } from "../../model-provider/src/index.ts";
import { openTeamStore } from "../../team-store/src/index.ts";
import { loadTargetRepos } from "../src/config.ts";
import {
  listScopeRepoFiles,
  loadTeamScope,
  pendingIncomingRequests,
  planningDependencies,
  recordDependencies,
  recordSharedDependencies,
  scopePlanOptions,
  SHARED_CROSS_TEAM_FILE,
  surfaceIncomingRequests,
} from "../src/cross-team-dependency.ts";
import { handleChat, handleSelect, type EngineContext } from "../src/engine.ts";
import { changedSinceSnapshot, checkoutFileSnapshot, restoreBaseline } from "../src/generate.ts";
import { generateWorkspaceProducts } from "../src/generate-products.ts";
import { optionCardSchema, type OptionCard } from "../src/schema.ts";
import { readGateStamp, worktreeTreeHash, writeGateStamp } from "../src/gate-stamp.ts";
import "./fixture-browser-checkers.ts";

process.env.TRIO_DELIVERY_MODE = "local";
process.env.TRIO_BUILDER_DRIVER = "tool-loop";

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "user.name=seed", "-c", "user.email=seed@localhost", ...args], { cwd, encoding: "utf8" }).trim();

const write = (root: string, rel: string, text: string): void => {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};

function teamYaml(paths: readonly string[]): string {
  return [
    "targetRepos:",
    "  - name: web",
    "    repo: example/web",
    "    defaultBranch: main",
    "    path: products/web",
    "    ownedPaths:",
    ...paths.map((path) => '      - "' + path + '"'),
    "",
  ].join("\n");
}

function workspace(): string {
  const root = mkdtempSync(join(tmpdir(), "trio-286-"));
  write(
    root,
    "trio.config.yaml",
    JSON.stringify({
      products: [{ name: "web", repo: "example/web", defaultBranch: "main", role: "frontend", stack: "nextjs", path: "products/web", contexts: ["alpha", "beta"] }],
    }),
  );
  generateWorkspaceProducts(root);
  write(root, "config/teams/platform/team.yaml", teamYaml(["apps/web/app/page.tsx", "apps/web/app/layout.tsx", "apps/web/app/context-nav.tsx", "apps/web/app/globals.css"]));
  write(root, "config/teams/alpha/team.yaml", teamYaml(["apps/web/app/alpha/**", "apps/web/tests/alpha/**"]));
  write(
    root,
    "config/teams/beta/team.yaml",
    teamYaml(["apps/web/app/beta/**", "apps/web/tests/beta/**", "apps/api/src/records/**", "apps/api/src/orders/**"]),
  );
  const repo = join(root, "products/web");
  git(repo, "init", "-q", "-b", "main");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "seed");
  return root;
}

type Write = { readonly path: string; readonly content: string };

function builderProvider(plan: unknown, writes: readonly (readonly Write[])[], prompts: string[], stampRoot?: string): ModelProvider {
  let turn = 0;
  let attempt = 0;
  return {
    id: "bedrock",
    modelId: "stub-tools",
    complete: async () => JSON.stringify(plan),
    converseTools: async (...args: unknown[]) => {
      prompts.push(JSON.stringify(args));
      turn += 1;
      const files = writes[Math.min(attempt, writes.length - 1)] ?? [];
      if (turn % 2 === 1) {
        return {
          text: "",
          stopReason: "tool_use",
          toolCalls: files.map((file, index) => ({ id: "w" + String(index), name: "write_file", input: { path: file.path, content: file.content } })), 
        };
      }
      if (stampRoot !== undefined) {
        const tree = worktreeTreeHash(stampRoot);
        writeGateStamp(stampRoot, tree);
        assert.notEqual(tree, "");
        assert.equal(readGateStamp(stampRoot), tree);
      }
      attempt += 1;
      return { text: "done", toolCalls: [], stopReason: "end_turn" };
    },
  };
}

function context(root: string, team: string, provider: ModelProvider, teams: readonly string[] = ["platform", "alpha", "beta"]): EngineContext {
  return {
    team,
    store: openTeamStore({ team, dataDir: join(root, "data") }),
    teams,
    targetRepos: loadTargetRepos(root, team),
    configRoot: root,
    targetRoot: join(root, "products/web"),
    dataDir: join(root, "data"),
    provider,
  };
}

function cards(ctx: EngineContext): OptionCard[] {
  return ctx.store
    .listMessages("chief-of-staff")
    .flatMap((message) => message.blocks)
    .filter((block) => block.kind === "option-card")
    .map((block) => optionCardSchema.parse(block.payload));
}

function chatText(ctx: EngineContext): string {
  return ctx.store.listMessages("chief-of-staff").map((message) => message.text).join("\n");
}

function attempts(prompts: readonly string[]): number {
  return Math.ceil(prompts.length / 2);
}

const shellPlan = {
  reply: "Here is a plan for the shell.",
  options: [
    { id: "full", label: "Shell and feature pages", detail: "Build the shell and feature pages across the app." },
    { id: "shell", label: "Shell layout only", detail: "Build the shared layout and home page inside the platform paths." },
    { id: "hold", label: "Hold for now", detail: "Save the plan without starting work." },
  ],
};

test("#286 platform shell plan stays in scope and each context team receives and builds its cross-team request", async () => {
  const root = workspace();
  try {
    const repo = join(root, "products/web");
    const platformPrompts: string[] = [];
    const platform = context(
      root,
      "platform",
      builderProvider(
        shellPlan,
        [
          [
            { path: "apps/web/app/alpha/nav.ts", content: 'export const nav = { href: "/alpha", label: "Alpha" };\n' },
            { path: "apps/web/app/beta/page.tsx", content: "export default function Page() {\n  return <h1>Beta</h1>;\n}\n" },
          ],
        ],
        platformPrompts,
      ),
    );
    await handleChat(platform, "chief-of-staff", "Build the product shell");
    const plan = cards(platform).find((card) => card.purpose === "plan");
    assert.ok(plan, chatText(platform));
    const labels = plan.options.map((option) => option.label);
    assert.equal(labels.includes("Shell and feature pages"), false, labels.join(" | "));
    assert.equal(labels.includes("Shell layout only"), true, labels.join(" | "));
    const planned = chatText(platform);
    assert.match(planned, /team alpha/);
    assert.match(planned, /team beta/);
    const shellOption = plan.options.find((option) => option.label === "Shell layout only")!;
    await handleSelect(platform, "chief-of-staff", { cardId: plan.id, optionIds: [shellOption.id] });
    assert.equal(attempts(platformPrompts), 1, "platform should stop after 1 attempt");
    const platformChat = chatText(platform);
    assert.match(platformChat, /Cross-team request: apps\/web\/app\/alpha\/nav\.ts is owned by team alpha/);
    assert.match(platformChat, /owned by team beta/);
    assert.equal(readFileSync(join(repo, "apps/web/app/alpha/nav.ts"), "utf8").includes("Alpha"), false);

    const shared = JSON.parse(readFileSync(join(root, "data", SHARED_CROSS_TEAM_FILE), "utf8")) as { sourceTeam: string; ownerTeam: string }[];
    assert.deepEqual([...new Set(shared.filter((item) => item.sourceTeam === "platform").map((item) => item.ownerTeam))].sort(), ["alpha", "beta"]);

    for (const team of ["alpha", "beta"]) {
      const prompts: string[] = [];
      const other = team === "alpha" ? "beta" : "alpha";
      const ctx = context(
        root,
        team,
        builderProvider(
          { reply: "Plan.", options: [{ id: "approve-build", label: "Approve and build" }] },
          [
            [
              { path: "apps/web/app/" + team + "/nav.ts", content: 'export const nav = { href: "/' + team + '", label: "' + team + ' entry" };\n' },
              { path: "apps/web/app/" + team + "/page.tsx", content: "export default function Page() {\n  return <h1>" + team + " page</h1>;\n}\n" },
              {
                path: "apps/web/tests/" + team + "/journey.spec.ts",
                content:
                  'import { expect, test } from "@playwright/test";\n' +
                  'test("' + team + ' page renders", { tag: "@AC1" }, async ({ page }) => {\n' +
                  '  await page.goto("/' + team + '");\n' +
                  '  await expect(page.getByRole("heading", { name: "' + team + ' page" })).toBeVisible();\n' +
                  "});\n",
              },
            ],
          ],
          prompts, repo,
        ),
      );
      await handleChat(ctx, "chief-of-staff", "What is next for my team?");
      const text = chatText(ctx);
      assert.match(text, new RegExp("Cross-team request for team " + team + " from team platform"), text);
      assert.match(text, new RegExp("apps/web/app/" + team + "/nav.ts"), text);
      const incoming = cards(ctx).filter((card) => card.purpose === "plan").at(-1);
      assert.ok(incoming, text);
      await handleSelect(ctx, "chief-of-staff", { cardId: incoming.id, optionIds: ["approve-build"] });
      assert.equal(attempts(prompts), 1, "expected 1 attempt for " + team);
      assert.equal(readFileSync(join(repo, "apps/web/app/" + team + "/nav.ts"), "utf8").includes(team + " entry"), true, chatText(ctx));
      assert.equal(readFileSync(join(repo, "apps/web/app/" + team + "/page.tsx"), "utf8").includes(team + " page"), true);
      assert.doesNotMatch(chatText(ctx), /is outside team/);
      assert.equal(readFileSync(join(repo, "apps/web/app/" + other + "/page.tsx"), "utf8").includes(team + " page"), false);
      assert.equal(pendingIncomingRequests(join(root, "data"), team).length, 0);
      if (team === "alpha") {
        git(repo, "add", "apps/web/app/alpha", "apps/web/tests/alpha");
        git(repo, "commit", "-q", "-m", "alpha merged");
      }
    }

    const failingPlatformPrompts: string[] = [];
    const failingPlatform = context(
      root,
      "platform",
      builderProvider(
        shellPlan,
        [[{ path: "apps/web/app/alpha/nav.ts", content: 'export const nav = { href: "/alpha", label: "Overwritten" };\n' }]],
        failingPlatformPrompts,
      ),
    );
    await handleChat(failingPlatform, "chief-of-staff", "Update the shell header");
    const retryPlan = cards(failingPlatform).filter((card) => card.purpose === "plan").at(-1)!;
    const retryChoice = retryPlan.options.find((option) => option.id !== "hold" && !option.id.startsWith("adjust"))!;
    await handleSelect(failingPlatform, "chief-of-staff", { cardId: retryPlan.id, optionIds: [retryChoice.id] });
    assert.equal(attempts(failingPlatformPrompts), 1);
    assert.equal(readFileSync(join(repo, "apps/web/app/alpha/nav.ts"), "utf8").includes("alpha entry"), true);
    assert.equal(readFileSync(join(repo, "apps/web/app/alpha/page.tsx"), "utf8").includes("alpha page"), true);
    assert.equal(readFileSync(join(repo, "apps/web/app/beta/nav.ts"), "utf8").includes("beta entry"), true);
    assert.equal(readFileSync(join(repo, "apps/web/app/beta/page.tsx"), "utf8").includes("beta page"), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("#286 missing backend routes not named after teams (/api/v1/records, /api/v1/orders) resolve structurally and stop after one attempt", async () => {
  const root = workspace();
  try {
    const repo = join(root, "products/web");
    write(
      repo,
      ".trio/sibling-contracts.json",
      JSON.stringify({
        backends: [{ name: "api", openapi: { paths: { "/api/v1/items": { get: {} } } }, routes: [{ method: "GET", path: "/api/v1/items", source: "openapi" }] }],
        frontends: [],
      }) + "\n",
    );
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "contracts");
    const prompts: string[] = [];
    const page = (path: string): string =>
      'export default async function Page() {\n  const response = await fetch("http://api' +
      path +
      '");\n  const data = await response.json();\n  return <h1>{String(data.title ?? "")}</h1>;\n}\n';
    const alpha = context(
      root,
      "alpha",
      builderProvider(
        { reply: "Plan.", options: [{ id: "page", label: "Alpha page with records data", detail: "Show records from GET /api/v1/records." }] },
        [
          [{ path: "apps/web/app/alpha/page.tsx", content: page("/api/v1/records") }],
          [{ path: "apps/web/app/alpha/page.tsx", content: page("/api/v1/items") }],
        ],
        prompts,
      ),
    );
    await handleChat(alpha, "chief-of-staff", "Build the alpha page that shows GET /api/v1/records");
    const plan = cards(alpha).find((card) => card.purpose === "plan");
    assert.ok(plan, chatText(alpha));
    assert.equal(plan.options.some((option) => option.label === "Alpha page with records data"), false, plan.options.map((option) => option.label).join(" | "));
    const choice = plan.options.find((option) => option.id !== "hold" && !option.id.startsWith("adjust"))!;
    await handleSelect(alpha, "chief-of-staff", { cardId: plan.id, optionIds: [choice.id] });
    assert.equal(attempts(prompts), 1, "alpha must stop after 1 attempt on /api/v1/records");
    assert.match(prompts[0]!, /do not retry by pointing the call at a different existing route/);
    const text = chatText(alpha);
    assert.match(text, /Cross-team dependency: GET \/api\/v1\/records belongs to team beta/, text);
    const recorded = JSON.parse(readFileSync(join(root, "data", SHARED_CROSS_TEAM_FILE), "utf8")) as { ownerTeam: string; contract: string }[];
    assert.equal(recorded.some((item) => item.ownerTeam === "beta" && item.contract === "GET /api/v1/records"), true, JSON.stringify(recorded));
    assert.equal(readFileSync(join(repo, "apps/web/app/alpha/page.tsx"), "utf8").includes("/api/v1/items"), false);

    const orderPrompts: string[] = [];
    const alphaOrders = context(
      root,
      "alpha",
      builderProvider(
        { reply: "Plan.", options: [{ id: "orders", label: "Build orders view", detail: "Calls /api/v1/orders." }] },
        [[{ path: "apps/web/app/alpha/page.tsx", content: page("/api/v1/orders") }]],
        orderPrompts,
      ),
    );
    await handleChat(alphaOrders, "chief-of-staff", "Build the alpha page to show GET /api/v1/orders");
    const orderPlan = cards(alphaOrders).filter((card) => card.purpose === "plan").at(-1)!;
    const orderChoice = orderPlan.options.find((option) => option.id !== "hold" && !option.id.startsWith("adjust"))!;
    await handleSelect(alphaOrders, "chief-of-staff", { cardId: orderPlan.id, optionIds: [orderChoice.id] });
    assert.equal(attempts(orderPrompts), 1);
    const recordedAfter = JSON.parse(readFileSync(join(root, "data", SHARED_CROSS_TEAM_FILE), "utf8")) as { ownerTeam: string; contract: string }[];
    assert.equal(recordedAfter.some((item) => item.ownerTeam === "beta" && item.contract === "GET /api/v1/orders"), true, JSON.stringify(recordedAfter));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("#286 planner checks explicit option paths structurally and drops Shell and feature pages", () => {
  const root = workspace();
  try {
    const repo = join(root, "products/web");
    const scope = loadTeamScope("platform", [root, repo]);
    const repoFiles = listScopeRepoFiles([repo]);
    const result = scopePlanOptions(
      scope,
      [
        { id: "a", label: "Shell and feature pages", detail: "Build the shell and feature pages." },
        { id: "b", label: "Layout tweak", detail: "Small tweak.", paths: ["apps/web/app/beta/page.tsx"] },
        { id: "c", label: "Shell layout only", detail: "Edit shared shell.", paths: ["apps/web/app/layout.tsx", "apps/web/app/page.tsx"] },
        { id: "hold", label: "Hold for now", detail: "Wait." },
      ],
      repoFiles,
    );
    assert.deepEqual(result.kept.map((item) => item.id), ["c", "hold"]);
    assert.deepEqual([...result.outOfScopeByOwner.keys()].sort(), ["alpha", "beta"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("#286 unrelated delivery does not close pending incoming cross-team requests until required paths are delivered", async () => {
  const root = workspace();
  try {
    const repo = join(root, "products/web");
    const dataDir = join(root, "data");
    recordDependencies(repo, dataDir, [
      {
        sourceTeam: "platform",
        ownerTeam: "alpha",
        contract: "nav entry and page (apps/web/app/alpha/nav.ts, apps/web/app/alpha/page.tsx)",
        message: "Cross-team request from team platform to team alpha: please add the nav entry and page.",
        paths: ["apps/web/app/alpha/nav.ts", "apps/web/app/alpha/page.tsx"],
      },
    ]);

    const unrelatedPrompts: string[] = [];
    const alphaUnrelated = context(
      root,
      "alpha",
      builderProvider(
        { reply: "Plan.", options: [{ id: "approve-build", label: "Approve and build" }] },
        [
          [
            {
              path: "apps/web/tests/alpha/unrelated.test.mjs",
              content: 'import assert from "node:assert/strict";\nimport { test } from "node:test";\ntest("ok", () => assert.equal(1, 1));\n',
            },
          ],
        ],
        unrelatedPrompts, repo,
      ),
    );
    await handleChat(alphaUnrelated, "chief-of-staff", "Add an alpha unit test");
    const plan = cards(alphaUnrelated).filter((card) => card.purpose === "plan").at(-1)!;
    await handleSelect(alphaUnrelated, "chief-of-staff", { cardId: plan.id, optionIds: ["approve-build"] });
    assert.equal(attempts(unrelatedPrompts), 1);
    assert.equal(pendingIncomingRequests(dataDir, "alpha").length, 1, "unrelated test-only delivery must not close nav/page request");

    const fulfillingPrompts: string[] = [];
    const alphaFulfil = context(
      root,
      "alpha",
      builderProvider(
        { reply: "Plan.", options: [{ id: "approve-build", label: "Approve and build" }] },
        [
          [
            { path: "apps/web/app/alpha/nav.ts", content: 'export const nav = { href: "/alpha", label: "Alpha nav" };\n' },
            { path: "apps/web/app/alpha/page.tsx", content: "export default function Page() {\n  return <h1>Alpha</h1>;\n}\n" },
            {
              path: "apps/web/tests/alpha/journey.spec.ts",
              content:
                'import { expect, test } from "@playwright/test";\ntest("alpha", { tag: "@AC1" }, async ({ page }) => {\n  await page.goto("/alpha");\n  await expect(page.getByRole("heading", { name: "Alpha" })).toBeVisible();\n});\n',
            },
          ],
        ],
        fulfillingPrompts, repo,
      ),
    );
    await handleChat(alphaFulfil, "chief-of-staff", "Build the alpha nav entry and page");
    const fulfilPlan = cards(alphaFulfil).filter((card) => card.purpose === "plan").at(-1)!;
    await handleSelect(alphaFulfil, "chief-of-staff", { cardId: fulfilPlan.id, optionIds: ["approve-build"] });
    assert.equal(attempts(fulfillingPrompts), 1);
    assert.equal(pendingIncomingRequests(dataDir, "alpha").length, 0, "fulfilling delivery must close the request");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("#286 malformed cross-team-requests.json fails closed without overwriting and valid writes are atomic", () => {
  const root = mkdtempSync(join(tmpdir(), "trio-286-json-"));
  try {
    const repo = join(root, "repo");
    const dataDir = join(root, "data");
    mkdirSync(repo, { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    const sharedPath = join(dataDir, SHARED_CROSS_TEAM_FILE);
    writeFileSync(sharedPath, "{malformed json");

    assert.throws(() => pendingIncomingRequests(dataDir, "alpha"), /malformed JSON/);
    assert.throws(() => surfaceIncomingRequests(dataDir, "alpha"), /malformed JSON/);
    assert.throws(
      () =>
        recordDependencies(repo, dataDir, [
          { sourceTeam: "platform", ownerTeam: "alpha", contract: "apps/web/app/alpha/nav.ts", message: "request" },
        ]),
      /malformed JSON/,
    );
    assert.throws(
      () =>
        recordSharedDependencies(dataDir, [
          { sourceTeam: "platform", ownerTeam: "alpha", contract: "apps/web/app/alpha/nav.ts", message: "request" },
        ]),
      /malformed JSON/,
    );
    assert.equal(readFileSync(sharedPath, "utf8"), "{malformed json");

    unlinkSync(sharedPath);
    recordDependencies(repo, dataDir, [
      { sourceTeam: "platform", ownerTeam: "alpha", contract: "apps/web/app/alpha/nav.ts", message: "request" },
    ]);
    assert.equal(pendingIncomingRequests(dataDir, "alpha").length, 1);
    assert.equal(readdirSync(dataDir).some((name) => name.startsWith(".tmp-")), false);
    const deliveryDir = join(repo, ".trio-delivery");
    assert.equal(existsSync(deliveryDir) && readdirSync(deliveryDir).some((name) => name.startsWith(".tmp-")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("#286 non-page team (docs/architecture/**) receives no page request and uncovered pages route to defaultOwner or fail closed", () => {
  const root = workspace();
  try {
    const repo = join(root, "products/web");
    write(root, "config/teams/architect/team.yaml", teamYaml(["docs/architecture/**"]));
    const scopeNoDefault = loadTeamScope("platform", [root, repo]);
    const repoFiles = listScopeRepoFiles([repo]);
    const requests = planningDependencies(scopeNoDefault, "Build the product shell", repoFiles);
    assert.deepEqual(requests.map((item) => item.ownerTeam).sort(), ["alpha", "beta"]);
    assert.equal(requests.some((item) => item.ownerTeam === "architect"), false);

    write(repo, "apps/web/app/gamma/nav.ts", 'export const nav = { href: "/gamma", label: "gamma" };\n');
    const filesWithGamma = listScopeRepoFiles([repo]);
    assert.throws(
      () => planningDependencies(scopeNoDefault, "Build the product shell", filesWithGamma),
      /apps\/web\/app\/gamma\/nav\.ts is not covered by any team's ownedPaths and defaultOwner is not set/,
    );

    const scopeWithDefault = loadTeamScope("platform", [root, repo], {
      teamOwners: scopeNoDefault.teams,
      ownedPaths: scopeNoDefault.teams.find((entry) => entry.team === "platform")!.paths,
      sharedPaths: [],
      defaultOwner: "platform-ops",
    });
    const withDefault = planningDependencies(scopeWithDefault, "Build the product shell", filesWithGamma);
    assert.equal(withDefault.some((item) => item.ownerTeam === "platform-ops" && item.paths?.includes("apps/web/app/gamma/nav.ts")), true);
    assert.equal(withDefault.some((item) => item.ownerTeam === "architect"), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("#286 restoreBaseline preserves binary files byte-for-byte without UTF-8 corruption", () => {
  const dir = mkdtempSync(join(tmpdir(), "trio-286-bin-"));
  try {
    const pngBytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe, 0x00, 0x80, 0xc3, 0x28]);
    const deletedBytes = Uint8Array.from([0x00, 0xff, 0x81, 0x99, 0xfe, 0xed, 0xfa, 0xce]);
    mkdirSync(join(dir, "assets"), { recursive: true });
    writeFileSync(join(dir, "assets/logo.png"), pngBytes);
    writeFileSync(join(dir, "assets/icon.bin"), deletedBytes);

    const before = checkoutFileSnapshot(dir);
    writeFileSync(join(dir, "assets/logo.png"), Uint8Array.from([1, 2, 3]));
    unlinkSync(join(dir, "assets/icon.bin"));
    writeFileSync(join(dir, "assets/stray.txt"), "stray");

    restoreBaseline(dir, before);
    assert.equal(Buffer.compare(readFileSync(join(dir, "assets/logo.png")), pngBytes), 0);
    assert.equal(Buffer.compare(readFileSync(join(dir, "assets/icon.bin")), deletedBytes), 0);
    assert.equal(existsSync(join(dir, "assets/stray.txt")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("#286 checkoutFileSnapshot and restoreBaseline track more than 5000 files without silent truncation", () => {
  const dir = mkdtempSync(join(tmpdir(), "trio-286-5000-"));
  try {
    for (let bucket = 0; bucket < 51; bucket += 1) {
      const sub = join(dir, "b" + String(bucket).padStart(2, "0"));
      mkdirSync(sub, { recursive: true });
      for (let i = 0; i < 100; i += 1) {
        writeFileSync(join(sub, "f" + String(i).padStart(3, "0") + ".txt"), "v1");
      }
    }
    writeFileSync(join(dir, "z-after-5000.txt"), "original");
    const before = checkoutFileSnapshot(dir);
    assert.equal(before.size, 5101);
    writeFileSync(join(dir, "z-after-5000.txt"), "mutated");
    assert.deepEqual(changedSinceSnapshot(dir, before), ["z-after-5000.txt"]);
    restoreBaseline(dir, before);
    assert.equal(readFileSync(join(dir, "z-after-5000.txt"), "utf8"), "original");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
