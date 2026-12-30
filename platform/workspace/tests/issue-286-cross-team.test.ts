import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import type { ModelProvider } from "../../model-provider/src/index.ts";
import { openTeamStore } from "../../team-store/src/index.ts";
import { loadTargetRepos } from "../src/config.ts";
import { handleChat, handleSelect, type EngineContext } from "../src/engine.ts";
import { generateWorkspaceProducts } from "../src/generate-products.ts";
import { optionCardSchema, type OptionCard } from "../src/schema.ts";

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
  write(root, "config/teams/beta/team.yaml", teamYaml(["apps/web/app/beta/**", "apps/web/tests/beta/**"]));
  const repo = join(root, "products/web");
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
    teams: ["platform", "alpha", "beta"],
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
    { id: "full", label: "Full Product Shell", detail: "Build the shell and wire every context page and nav entry for all teams." },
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
    assert.equal(labels.includes("Full Product Shell"), false, labels.join(" | "));
    assert.equal(labels.includes("Shell layout only"), true, labels.join(" | "));
    const planned = chatText(platform);
    assert.match(planned, /team alpha/);
    assert.match(planned, /team beta/);
    const shellOption = plan.options.find((option) => option.label === "Shell layout only")!;
    await handleSelect(platform, "chief-of-staff", { cardId: plan.id, optionIds: [shellOption.id] });
    assert.equal(attempts(platformPrompts), 1, platformPrompts.join("\n"));
    const platformChat = chatText(platform);
    assert.match(platformChat, /Cross-team request: apps\/web\/app\/alpha\/nav\.ts is owned by team alpha/);
    assert.match(platformChat, /owned by team beta/);
    assert.equal(readFileSync(join(repo, "apps/web/app/alpha/nav.ts"), "utf8").includes("Alpha"), false);

    const shared = JSON.parse(readFileSync(join(root, "data/cross-team-requests.json"), "utf8")) as { sourceTeam: string; ownerTeam: string }[];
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
                  'test("' + team + ' page renders", async ({ page }) => {\n' +
                  '  await page.goto("/' + team + '");\n' +
                  '  await expect(page.getByRole("heading", { name: "' + team + ' page" })).toBeVisible();\n' +
                  "});\n",
              },
            ],
          ],
          prompts,
        ),
      );
      await handleChat(ctx, "chief-of-staff", "What is next for my team?");
      const text = chatText(ctx);
      assert.match(text, new RegExp("Cross-team request for team " + team + " from team platform"), text);
      assert.match(text, new RegExp("nav entry and page for " + team), text);
      const incoming = cards(ctx).filter((card) => card.purpose === "plan").at(-1);
      assert.ok(incoming, text);
      await handleSelect(ctx, "chief-of-staff", { cardId: incoming.id, optionIds: ["approve-build"] });
      assert.equal(attempts(prompts), 1, "expected 1 attempt for " + team);
      assert.equal(readFileSync(join(repo, "apps/web/app/" + team + "/nav.ts"), "utf8").includes(team + " entry"), true, chatText(ctx));
      assert.equal(readFileSync(join(repo, "apps/web/app/" + team + "/page.tsx"), "utf8").includes(team + " page"), true);
      assert.doesNotMatch(chatText(ctx), /is outside team/);
      assert.equal(readFileSync(join(repo, "apps/web/app/" + other + "/page.tsx"), "utf8").includes(team + " page"), false);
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

test("#286 a missing backend route owned by another team stops after one attempt and is recorded as a cross-team dependency", async () => {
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
      "export default async function Page() {\n  const response = await fetch(\"http://api" + path + "\");\n  const data = await response.json();\n  return <h1>{String(data.title ?? \"\")}</h1>;\n}\n";
    const alpha = context(
      root,
      "alpha",
      builderProvider(
        { reply: "Plan.", options: [{ id: "page", label: "Alpha page with beta data", detail: "Show beta records on the alpha page." }] },
        [
          [{ path: "apps/web/app/alpha/page.tsx", content: page("/api/v1/beta") }],
          [{ path: "apps/web/app/alpha/page.tsx", content: page("/api/v1/items") }],
        ],
        prompts,
      ),
    );
    await handleChat(alpha, "chief-of-staff", "Build the alpha page that shows GET /api/v1/beta records");
    const plan = cards(alpha).find((card) => card.purpose === "plan");
    assert.ok(plan, chatText(alpha));
    assert.equal(plan.options.some((option) => option.label === "Alpha page with beta data"), false, plan.options.map((option) => option.label).join(" | "));
    const choice = plan.options.find((option) => option.id !== "hold" && !option.id.startsWith("adjust"))!;
    await handleSelect(alpha, "chief-of-staff", { cardId: plan.id, optionIds: [choice.id] });
    assert.equal(attempts(prompts), 1, prompts.join("\n"));
    assert.match(prompts[0]!, /do not retry by pointing the call at a different existing route/);
    const text = chatText(alpha);
    assert.match(text, /Cross-team dependency: GET \/api\/v1\/beta belongs to team beta/, text);
    const recorded = JSON.parse(readFileSync(join(root, "data/cross-team-requests.json"), "utf8")) as { ownerTeam: string; contract: string }[];
    assert.equal(recorded.some((item) => item.ownerTeam === "beta" && item.contract === "GET /api/v1/beta"), true, JSON.stringify(recorded));
    assert.equal(existsSync(join(repo, "apps/web/app/alpha/page.tsx")) && readFileSync(join(repo, "apps/web/app/alpha/page.tsx"), "utf8").includes("/api/v1/items"), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
