import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";

import type { ModelProvider } from "../../model-provider/src/index.ts";
import { openTeamStore } from "../../team-store/src/index.ts";
import { checkoutPath } from "../src/config.ts";
import { handleChat, handleSelect } from "../src/engine.ts";
import { acceptanceCoverageProblems } from "../src/journey-match.ts";
import { ensurePlaywrightLintRules } from "../src/scaffold-prepare.ts";
import { typedCriteriaFromGoal, typedCriterionProblems } from "../src/typed-acceptance.ts";
import { optionCardSchema, type OptionCard, type TargetRepo } from "../src/schema.ts";
import "./fixture-browser-checkers.ts";

const repo: TargetRepo = { name: "shop", repo: "example/shop", defaultBranch: "main" };
const goal = "Build a home page with the Ready heading. Add the Saved message to the home page.";

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", ["-c", "user.name=seed", "-c", "user.email=seed@localhost", ...args], { cwd, encoding: "utf8" });
}

const journeys = [
  'import { expect, test } from "@playwright/test";',
  'test("home page shows Ready", { tag: "@AC1" }, async ({ page }) => {',
  '  await page.goto("/");',
  '  await expect(page.getByRole("heading", { name: "Ready" })).toBeVisible();',
  "});",
  'test("home page shows Saved", { tag: "@AC2" }, async ({ page }) => {',
  '  await page.goto("/");',
  '  await expect(page.getByText("Saved")).toBeVisible();',
  "});",
  "",
].join("\n");

const html = '<!doctype html><html lang=\\"en\\"><head><title>Ready</title><meta name=\\"viewport\\" content=\\"width=device-width, initial-scale=1\\"></head><body><main><h1>Ready</h1><p>Saved</p></main></body></html>';

function files(browser: boolean): { path: string; content: string }[] {
  return [
    { path: "package.json", content: JSON.stringify({ type: "module", scripts: { test: "node --test tests/health.test.js", start: "node src/server.js" }, ...(browser ? { devDependencies: { "@axe-core/playwright": "4.14.1", "@playwright/test": "1.66.0" } } : {}) }, null, 2) + "\n" },
    { path: ".gitignore", content: "node_modules/\ntest-results/\nplaywright-report/\n" },
    {
      path: "src/server.js",
      content: [
        'import { createServer } from "node:http";',
        "createServer((req, res) => {",
        '  if (req.url === "/health") {',
        '    res.writeHead(200, { "content-type": "application/json" });',
        '    res.end(JSON.stringify({ status: "ok" }));',
        "    return;",
        "  }",
        '  if (req.url === "/favicon.ico") {',
        "    res.writeHead(204);",
        "    res.end();",
        "    return;",
        "  }",
        '  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });',
        '  res.end("' + html + '");',
        '}).listen(Number(process.env.PORT ?? 3000), "0.0.0.0");',
        "",
      ].join("\n"),
    },
    { path: "tests/health.test.js", content: 'import assert from "node:assert/strict";\nimport { test } from "node:test";\ntest("health payload is ok", () => {\n  assert.equal(JSON.stringify({ status: "ok" }), \'{"status":"ok"}\');\n});\n' },
    { path: "Dockerfile", content: 'FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nEXPOSE 3000\nUSER node\nHEALTHCHECK CMD true\nCMD ["node", "src/server.js"]\n' },
    ...(browser
      ? [
          { path: "playwright.config.mjs", content: 'export default { testDir: ".", testMatch: "tests/**/*.spec.js" };\n' },
          { path: "tests/home.spec.js", content: journeys },
        ]
      : []),
  ];
}

async function delivered(browser: boolean, body: (fixture: {
  teamDir: string;
  checkout: string;
  prompts: readonly string[];
  record: { commit: string; criteria: string[] };
  merge: () => Promise<{ merges: number; reply: string }>;
}) => Promise<void>, humanGoal = goal): Promise<void> {
  const scratch = mkdtempSync(join(tmpdir(), "trio-merge-criteria-"));
  const saved = { ...process.env };
  const savedFetch = globalThis.fetch;
  const dataDir = join(scratch, "data");
  const store = openTeamStore({ team: "team-a", dataDir });
  try {
    const seed = join(scratch, "seed");
    mkdirSync(seed);
    git(seed, "init", "-q", "-b", "main");
    writeFileSync(join(seed, "README.md"), "shop\n");
    git(seed, "add", ".");
    git(seed, "commit", "-q", "-m", "seed");
    const remotes = join(scratch, "remotes");
    mkdirSync(join(remotes, "example"), { recursive: true });
    git(scratch, "clone", "--bare", "-q", seed, join(remotes, "example/shop.git"));
    const bin = join(scratch, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "gh"), '#!/bin/sh\ncase "$1 $2" in\n"issue create") echo https://github.com/example/shop/issues/1;;\n"pr create") echo https://github.com/example/shop/pull/1;;\n*) echo "[]";;\nesac\n');
    chmodSync(join(bin, "gh"), 0o755);
    Object.assign(process.env, {
      PATH: bin + delimiter + (process.env.PATH ?? ""),
      GITHUB_TOKEN: "stand-in",
      TRIO_BUILDER_DRIVER: "tool-loop",
      TRIO_DELIVERY_MODE: "github",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "url.file://" + remotes + "/.insteadOf",
      GIT_CONFIG_VALUE_0: "https://github.com/",
    });
    delete process.env.TRIO_COST_CONTROL_DIR;
    const chat: ModelProvider = { id: "openai-compatible", modelId: "stub-chat", complete: async () => "" };
    const prompts: string[] = [];
    const engineerProvider: ModelProvider = {
      id: "openai-compatible",
      modelId: "stub-engineer",
      complete: async (...args: unknown[]) => {
        prompts.push(JSON.stringify(args));
        return JSON.stringify({ files: files(browser), summary: "Add the Ready page.", testCommand: "node --test tests/health.test.js", dockerfilePath: "Dockerfile" });
      },
    };
    const ctx = { team: "team-a", store, dataDir, targetRepos: [repo], provider: chat, engineerProvider };
    const card = (purpose: OptionCard["purpose"]): OptionCard => {
      const found = store.listMessages("chief-of-staff").flatMap((message) => message.blocks)
        .filter((block) => block.kind === "option-card").map((block) => optionCardSchema.parse(block.payload)).filter((item) => item.purpose === purpose).at(-1);
      assert.ok(found, JSON.stringify(["chief-of-staff", "engineer"].flatMap((bot) => store.listMessages(bot)), null, 1));
      return found;
    };
    await handleChat(ctx, "chief-of-staff", humanGoal);
    await handleSelect(ctx, "chief-of-staff", { cardId: card("plan").id, optionIds: ["approve-build"] });
    const deploy = card("deploy");
    const teamDir = dirname(store.file);
    const record = JSON.parse(readFileSync(join(teamDir, "proof", "task-" + String(deploy.context?.taskId) + ".json"), "utf8")) as { commit: string; criteria: string[] };
    await body({
      teamDir,
      checkout: checkoutPath(teamDir, repo),
      prompts,
      record,
      merge: async () => {
        let merges = 0;
        globalThis.fetch = (async () => {
          merges += 1;
          return new Response(JSON.stringify({ sha: "abcdef1234567890abcdef1234567890abcdef12", merged: true }), { status: 200, headers: { "content-type": "application/json" } });
        }) as typeof fetch;
        await handleSelect(ctx, "chief-of-staff", { cardId: deploy.id, optionIds: ["merge-deploy"] });
        return { merges, reply: store.listMessages("chief-of-staff").filter((message) => message.role === "assistant").at(-1)?.text ?? "" };
      },
    });
  } finally {
    globalThis.fetch = savedFetch;
    store.close();
    process.env = saved;
    rmSync(scratch, { recursive: true, force: true });
  }
}

test("the merge record names every proven criterion and merge is refused when a later criterion loses its artefacts", { timeout: 300_000 }, async () => {
  await delivered(true, async (fixture) => {
    assert.deepEqual(fixture.record.criteria, ["AC1", "AC2"]);
    const manifest = JSON.parse(readFileSync(join(fixture.teamDir, "proof", fixture.record.commit, "manifest.json"), "utf8")) as { shots: { criterion: string; trace: string }[] };
    const second = manifest.shots.find((shot) => shot.criterion === "AC2");
    assert.ok(second);
    rmSync(join(fixture.teamDir, "proof", fixture.record.commit, second.trace));
    const outcome = await fixture.merge();
    assert.equal(outcome.merges, 0, outcome.reply);
    assert.match(outcome.reply, /the journey trace is missing for: AC2/);
  });
});

test("a delivery with every criterion proven still merges", { timeout: 300_000 }, async () => {
  await delivered(true, async (fixture) => {
    const outcome = await fixture.merge();
    assert.equal(outcome.merges > 0, true, outcome.reply);
  });
});

test("a delivery without a browser app records and excludes every criterion and still merges", { timeout: 300_000 }, async () => {
  await delivered(false, async (fixture) => {
    assert.deepEqual(fixture.record.criteria, ["AC1", "AC2"]);
    const manifest = JSON.parse(readFileSync(join(fixture.teamDir, "proof", fixture.record.commit, "manifest.json"), "utf8")) as { excluded: { criterion: string; text: string }[] };
    assert.deepEqual(manifest.excluded.map((item) => [item.criterion, item.text]), [["AC1", "Build a home page with the Ready heading."], ["AC2", "Add the Saved message to the home page."]]);
    const outcome = await fixture.merge();
    assert.equal(outcome.merges > 0, true, outcome.reply);
  });
});

const recordedGoal = "Build the product shell in this monorepo: the Next.js website needs a shared layout with navigation to Home, Check a contact, Scam alerts and Verify a message, a home page that explains the product and links to those three checks, and consistent styling that works at 390px and on desktop. The data service must provide a real health endpoint, and the home page must read and show that service status.";

test("the recorded plain-English goal feeds the same criteria to the brief, lint, coverage and proof", { timeout: 300_000 }, async () => {
  await delivered(false, async (fixture) => {
    const file = JSON.parse(readFileSync(join(fixture.checkout, ".git", "trio-acceptance.json"), "utf8")) as { ids: string[]; criteria: { id: string; outcome: string }[] };
    assert.deepEqual(typedCriterionProblems(file), []);
    assert.deepEqual(file.criteria, typedCriteriaFromGoal(recordedGoal));
    assert.deepEqual(file.ids, ["AC1", "AC2"]);
    for (const item of file.criteria) assert.equal(fixture.prompts.some((prompt) => prompt.includes(item.id + ": " + item.outcome)), true, item.id);
    assert.deepEqual(fixture.record.criteria, file.ids);

    const replay = mkdtempSync(join(tmpdir(), "trio-single-source-"));
    try {
      execFileSync("tar", ["-xzf", join(import.meta.dirname, "fixtures/pr8-bc638e6.tar.gz"), "-C", replay, "--strip-components=1"]);
      git(replay, "init", "-q", "-b", "main");
      writeFileSync(join(replay, ".git", "trio-acceptance.json"), JSON.stringify({ ...file, browserRequired: true }));
      symlinkSync(join(import.meta.dirname, "../../../node_modules"), join(replay, "apps/truecontact-web/node_modules"), "dir");
      ensurePlaywrightLintRules(replay);
      const lint = readFileSync(join(replay, "packages/eslint-config/next.js"), "utf8");
      const allowed = /"allowedTags": (\[[^\]]*\])/.exec(lint)?.[1] ?? "[]";
      assert.deepEqual(JSON.parse(allowed), file.ids.map((id) => "@" + id));
      assert.deepEqual(acceptanceCoverageProblems(replay, join(replay, ".git")), file.ids.map((id) => "Fix: acceptance criterion has no journey: " + id));
    } finally {
      rmSync(replay, { recursive: true, force: true });
    }
  }, recordedGoal);
});
