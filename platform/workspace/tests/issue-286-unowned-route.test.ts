import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import type { ModelProvider } from "../../model-provider/src/index.ts";
import { openTeamStore } from "../../team-store/src/index.ts";
import { loadTargetRepos } from "../src/config.ts";
import {
  crossTeamDependencies,
  CROSS_TEAM_DEPENDENCY_FILE,
  recordCrossTeamDependencies,
  recordDependencies,
  UnownedRouteError,
  listScopeRepoFiles,
  loadTeamScope,
  scopePlanOptions,
  SHARED_CROSS_TEAM_FILE,
} from "../src/cross-team-dependency.ts";
import { handleChat, handleSelect, type EngineContext } from "../src/engine.ts";
import { generateWorkspaceProducts } from "../src/generate-products.ts";
import { optionCardSchema, type OptionCard } from "../src/schema.ts";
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

type Layout = { readonly contractOwner?: boolean; readonly defaultOwner?: string; readonly singleBackend?: boolean };

function workspace(layout: Layout = {}): string {
  const root = mkdtempSync(join(tmpdir(), "trio-286-unowned-"));
  write(
    root,
    "trio.config.yaml",
    JSON.stringify({
      products: [{ name: "web", repo: "example/web", defaultBranch: "main", role: "frontend", stack: "nextjs", path: "products/web", contexts: ["alpha", "beta"] }],
    }),
  );
  generateWorkspaceProducts(root);
  write(root, "config/teams/platform/team.yaml", teamYaml(["apps/web/app/page.tsx", "apps/web/app/layout.tsx", "apps/web/app/context-nav.tsx", "apps/web/app/globals.css"]));
  write(root, "config/teams/alpha/team.yaml", teamYaml(layout.singleBackend === true ? ["apps/web/app/alpha/**", "apps/web/tests/alpha/**"] : ["apps/web/app/alpha/**", "apps/web/tests/alpha/**", "apps/api/src/alpha/**"]));
  write(root, "config/teams/beta/team.yaml", teamYaml(["apps/web/app/beta/**", "apps/web/tests/beta/**", "apps/api/src/beta/**"]));
  if (layout.contractOwner !== false) {
    write(root, "config/teams/architect/team.yaml", teamYaml(["packages/api-contract/**"]));
  }
  if (layout.defaultOwner !== undefined) {
    write(root, "config/teams/delta/team.yaml", teamYaml(["docs/architecture/**"]));
    write(root, ".trio/path-ownership.json", JSON.stringify({ teams: [], defaultOwner: layout.defaultOwner }) + "\n");
  }
  const repo = join(root, "products/web");
  write(repo, "packages/api-contract/package.json", JSON.stringify({ name: "@repo/api-contract", version: "0.0.0" }) + "\n");
  write(
    repo,
    ".trio/sibling-contracts.json",
    JSON.stringify({
      backends: [{ name: "api", openapi: { paths: { "/api/v1/items": { get: {} } } }, routes: [{ method: "GET", path: "/api/v1/items", source: "openapi" }] }],
      frontends: [],
    }) + "\n",
  );
  git(repo, "init", "-q", "-b", "main");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "seed");
  return root;
}

type Write = { readonly path: string; readonly content: string };

function builderProvider(plan: unknown, writes: readonly (readonly Write[])[], prompts: string[]): ModelProvider {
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
      attempt += 1;
      return { text: "done", toolCalls: [], stopReason: "end_turn" };
    },
  };
}

function context(root: string, team: string, provider: ModelProvider): EngineContext {
  return {
    team,
    store: openTeamStore({ team, dataDir: join(root, "data") }),
    teams: ["platform", "alpha", "beta", "architect", "delta"],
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

const page = (path: string): string =>
  'export default async function Page() {\n  const response = await fetch("http://api' +
  path +
  '");\n  const data = await response.json();\n  return <h1>{String(data.title ?? "")}</h1>;\n}\n';

async function buildShipments(root: string, prompts: string[], firstPath = "/api/v1/shipments", team = "alpha"): Promise<EngineContext> {
  const alpha = context(
    root,
    team,
    builderProvider(
      { reply: "Plan.", options: [{ id: "page", label: team === "alpha" ? "Alpha page with shipments data" : "Team page with shipments data", detail: "Show shipments data from GET /api/v1/shipments." }] },
      [
        [{ path: "apps/web/app/" + team + "/page.tsx", content: page(firstPath) }],
        [{ path: "apps/web/app/" + team + "/page.tsx", content: page("/items") }],
        [{ path: "apps/web/app/" + team + "/page.tsx", content: page("/api/v1/items") }],
      ],
      prompts,
    ),
  );
  await handleChat(alpha, "chief-of-staff", "Build the " + team + " page that shows GET /api/v1/shipments");
  const plan = cards(alpha).filter((card) => card.purpose === "plan").at(-1);
  assert.ok(plan, chatText(alpha));
  const choice = plan.options.find((option) => option.id !== "hold" && !option.id.startsWith("adjust"))!;
  await handleSelect(alpha, "chief-of-staff", { cardId: plan.id, optionIds: [choice.id] });
  return alpha;
}

function sharedRecords(root: string): { ownerTeam: string; contract: string; message: string }[] {
  const file = join(root, "data", SHARED_CROSS_TEAM_FILE);
  if (!existsSync(file)) return [];
  return JSON.parse(readFileSync(file, "utf8")) as { ownerTeam: string; contract: string; message: string }[];
}

test("#286 unowned missing route stops after one attempt and asks the contract owner to define it and give it an owner", async () => {
  const root = workspace();
  try {
    const prompts: string[] = [];
    const alpha = await buildShipments(root, prompts);
    assert.equal(attempts(prompts), 1, "alpha must stop after 1 attempt on an unowned route");
    const recorded = sharedRecords(root);
    const request = recorded.find((item) => item.contract === "GET /api/v1/shipments");
    assert.ok(request, JSON.stringify(recorded) + "\n" + chatText(alpha));
    assert.equal(request.ownerTeam, "architect", JSON.stringify(recorded));
    assert.match(request.message, /define GET \/api\/v1\/shipments and give it an owner/);
    assert.equal(recorded.some((item) => item.ownerTeam === "beta" || item.ownerTeam === "alpha"), false, JSON.stringify(recorded));
    assert.deepEqual(recorded.map((item) => item.contract), ["GET /api/v1/shipments"]);
    assert.equal(chatText(alpha).includes(request.message), true, chatText(alpha));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("#286 unowned missing route with no contract owner fails closed with a Fix error after one attempt", async () => {
  const root = workspace({ contractOwner: false });
  try {
    const prompts: string[] = [];
    const alpha = await buildShipments(root, prompts);
    assert.equal(attempts(prompts), 1, "alpha must stop after 1 attempt when no team owns the route or the contract");
    assert.match(chatText(alpha), /Fix: GET \/api\/v1\/shipments is missing and no team owns its route or the contract or openapi path/, chatText(alpha));
    const evidence = alpha.store.listTasks().map((task) => task.qaEvidence ?? "").join("\n");
    assert.match(evidence, /Attempt 1\/3 failed: [\s\S]*Fix: GET \/api\/v1\/shipments is missing and no team owns its route or the contract or openapi path/, evidence);
    assert.doesNotMatch(evidence, /Attempt 2\//, evidence);
    assert.deepEqual(sharedRecords(root), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("#286 unowned missing route stops after one attempt when the builder reroutes to /items on the first attempt", async () => {
  for (const contractOwner of [true, false]) {
    const root = workspace({ contractOwner });
    try {
      const prompts: string[] = [];
      const alpha = await buildShipments(root, prompts, "/items");
      assert.equal(attempts(prompts), 1, chatText(alpha));
      const recorded = sharedRecords(root);
      if (contractOwner) {
        assert.deepEqual(recorded.map((item) => [item.ownerTeam, item.contract]), [["architect", "GET /api/v1/shipments"]]);
      } else {
        assert.deepEqual(recorded, []);
        const message = "Fix: GET /api/v1/shipments is missing and no team owns its route or the contract or openapi path";
        assert.equal(chatText(alpha).includes(message), true, chatText(alpha));
        const evidence = alpha.store.listTasks().map((task) => task.qaEvidence ?? "").join("\n");
        assert.equal(evidence.includes(message), true, evidence);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("#286 route owner is never guessed from defaultOwner or the single backend team, and starter routes and package names are not dependencies", () => {
  for (const layout of [{ defaultOwner: "delta" }, { contractOwner: false }, { contractOwner: false, defaultOwner: "delta", singleBackend: true }, { singleBackend: true }] as Layout[]) {
    const root = workspace(layout);
    try {
      const repo = join(root, "products/web");
      write(repo, "apps/web/app/alpha/page.tsx", page("/api/v1/shipments"));
      const scope = loadTeamScope("alpha", [root, repo]);
      const requestText = [
        "Build the alpha page that shows GET /api/v1/shipments.",
        "The starter serves GET /items and POST /items.",
        "Shared packages: @repo/eslint-config and @repo/typescript-config.",
      ].join("\n");
      let recorded: { ownerTeam: string; contract: string }[] = [];
      let failure = "";
      try {
        recorded = crossTeamDependencies({ checkout: repo, scope, dataDir: join(root, "data"), requestText });
      } catch (error) {
        failure = error instanceof Error ? error.message : String(error);
        if (error instanceof UnownedRouteError) recorded = [...error.dependencies];
      }
      const label = JSON.stringify(layout);
      assert.equal(recorded.some((item) => item.ownerTeam === "delta"), false, label + " " + JSON.stringify(recorded));
      assert.equal(recorded.some((item) => /\/(items|eslint-config|typescript-config)$/.test(item.contract)), false, label + " " + JSON.stringify(recorded));
      const shipments = recorded.filter((item) => item.contract === "GET /api/v1/shipments");
      if (layout.contractOwner === false) {
        assert.deepEqual(shipments, [], label + " " + JSON.stringify(recorded));
        assert.match(failure, /^Fix: GET \/api\/v1\/shipments is missing and no team owns its route or the contract or openapi path/, label + " " + failure);
      } else {
        assert.deepEqual(shipments.map((item) => item.ownerTeam), ["architect"], label + " " + JSON.stringify(recorded) + failure);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("#286 planner combines declared option paths with paths found in the option text", () => {
  const root = workspace();
  try {
    const repo = join(root, "products/web");
    const scope = loadTeamScope("platform", [root, repo]);
    const repoFiles = listScopeRepoFiles([repo]);
    const result = scopePlanOptions(
      scope,
      [
        { id: "a", label: "Shell and feature pages", detail: "Build the shell and feature pages.", paths: ["apps/web/app/page.tsx"] },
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

test("#286 contract owner delivering an unowned missing route fails closed without a request to itself", async () => {
  for (const team of ["architect", "alpha"]) {
    const root = workspace(team === "alpha" ? { contractOwner: false } : {});
    try {
      const repo = join(root, "products/web");
      if (team === "architect") {
        write(root, "config/teams/architect/team.yaml", teamYaml(["packages/api-contract/**", "apps/web/app/architect/**", "apps/web/tests/architect/**"]));
      } else {
        write(root, "config/teams/alpha/team.yaml", teamYaml(["apps/web/app/alpha/**", "apps/web/tests/alpha/**", "apps/api/src/alpha/**", "packages/api-contract/**"]));
      }
      const prompts: string[] = [];
      const ctx = await buildShipments(root, prompts, "/api/v1/shipments", team);
      assert.equal(attempts(prompts), 1, chatText(ctx));
      const files = [join(repo, CROSS_TEAM_DEPENDENCY_FILE), join(root, "data", SHARED_CROSS_TEAM_FILE)];
      const checkNoSelf = (path: string): void => {
        if (!existsSync(path)) return;
        const records = JSON.parse(readFileSync(path, "utf8")) as { sourceTeam: string; ownerTeam: string }[];
        assert.deepEqual(records.filter((item) => item.sourceTeam === item.ownerTeam), [], path);
      };
      for (const path of files) checkNoSelf(path);
      const walk = (dir: string): void => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          if (entry.name === ".git" || entry.name === "node_modules") continue;
          const full = join(dir, entry.name);
          if (entry.isDirectory()) walk(full);
          else if (entry.name === "cross-team-dependencies.json" || entry.name === SHARED_CROSS_TEAM_FILE) checkNoSelf(full);
        }
      };
      walk(root);
      const message = "Fix: GET /api/v1/shipments is missing and no team owns its route or the contract or openapi path";
      assert.equal(chatText(ctx).includes(message), true, chatText(ctx));
      assert.equal(chatText(ctx).includes("Ask team " + team + " to define"), false, chatText(ctx));
      const evidence = ctx.store.listTasks().map((task) => task.qaEvidence ?? "").join("\n");
      assert.equal(evidence.includes(message), true, evidence);
      assert.match(evidence, /Attempt 1\/3 failed/);
      assert.doesNotMatch(evidence, /Attempt 2\//);

      const valid = { sourceTeam: "beta", ownerTeam: "architect", contract: "GET /api/v1/shipments", message: "Request" };
      const self = { ...valid, sourceTeam: "architect" };
      recordDependencies(repo, join(root, "data"), [valid]);
      const before = files.map((path) => readFileSync(path, "utf8"));
      assert.throws(() => recordCrossTeamDependencies(repo, [valid, self]), /Fix: team architect cannot raise a cross-team request to itself/);
      assert.throws(() => recordDependencies(repo, join(root, "data"), [valid, self]), /Fix: team architect cannot raise a cross-team request to itself/);
      assert.deepEqual(files.map((path) => readFileSync(path, "utf8")), before);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});
