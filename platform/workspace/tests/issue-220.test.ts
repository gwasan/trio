import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { nestjsAdapter } from "../src/adapters/nestjs.ts";
import { githubIssueTitle } from "../src/delivery.ts";
import { generateProduct, repairHints } from "../src/generate.ts";
import { resolvePlanTarget, selectDeliveryRepos } from "../src/product-config.ts";
import "./fixture-browser-checkers.ts";

const dualRepos = [
  {
    name: "acme-api",
    repo: "example/acme-api",
    defaultBranch: "main",
    role: "backend" as const,
    stack: "nestjs",
  },
  {
    name: "acme-web",
    repo: "example/acme-web",
    defaultBranch: "main",
    role: "frontend" as const,
    stack: "nextjs",
  },
];

const genericRepos = [
  {
    name: "api",
    repo: "example/api",
    defaultBranch: "main",
    role: "backend" as const,
    stack: "nestjs",
  },
  {
    name: "web",
    repo: "example/web",
    defaultBranch: "main",
    role: "frontend" as const,
    stack: "nextjs",
  },
];

const apiFirstRepos = [
  {
    name: "api",
    repo: "example/shop-api",
    defaultBranch: "main",
    role: "backend" as const,
    stack: "nestjs",
  },
  {
    name: "web",
    repo: "example/shop-web",
    defaultBranch: "main",
    role: "frontend" as const,
    stack: "nextjs",
  },
];

function pickedRepos(request: string, repos: typeof dualRepos): string[] {
  return selectDeliveryRepos(request, repos).map((repo) => repo.repo);
}

test("explicit owner/repo and slug matches beat incidental API path mentions", () => {
  const prompt = "Build the search UI in example/acme-web consuming GET /api/v1/lookup";
  assert.deepEqual(pickedRepos(prompt, dualRepos), ["example/acme-web"]);
  assert.equal(resolvePlanTarget(prompt, dualRepos).targetRepo, "example/acme-web");
  assert.equal(resolvePlanTarget(prompt, dualRepos).targetProductId, "acme-web");

  assert.deepEqual(pickedRepos("Build the search UI in acme-web consuming GET /api/v1/lookup", dualRepos), [
    "example/acme-web",
  ]);
  assert.deepEqual(pickedRepos("Add POST /api/v1/verify in example/acme-api", dualRepos), ["example/acme-api"]);
  assert.deepEqual(pickedRepos("Ship the NestJS controller in acme-api", dualRepos), ["example/acme-api"]);
});

test("frontend and UI cues route to the Next.js repo even when an API path is mentioned", () => {
  const uiPrompt = "Build the search UI consuming GET /api/v1/lookup";
  assert.deepEqual(pickedRepos(uiPrompt, dualRepos), ["example/acme-web"]);
  assert.equal(resolvePlanTarget(uiPrompt, dualRepos).targetRepo, "example/acme-web");

  assert.deepEqual(pickedRepos("Add a Next.js page and React component for lookup search", dualRepos), [
    "example/acme-web",
  ]);
  assert.deepEqual(pickedRepos("Build the frontend screen for catalog search", dualRepos), [
    "example/acme-web",
  ]);
  assert.deepEqual(pickedRepos("Create the search UI in the web repository", apiFirstRepos), ["example/shop-web"]);
  assert.deepEqual(pickedRepos("Build the search UI consuming GET /api/v1/lookup", genericRepos), ["example/web"]);
});

test("backend and API cues route to the NestJS repo", () => {
  assert.deepEqual(pickedRepos("Add GET /api/v1/lookup to the NestJS backend API", dualRepos), ["example/acme-api"]);
  assert.deepEqual(pickedRepos("Add a NestJS controller, DTO, and service for POST /api/v1/verify", dualRepos), [
    "example/acme-api",
  ]);
  assert.deepEqual(pickedRepos("Implement the backend endpoint for catalog search", genericRepos), [
    "example/api",
  ]);
});

test("ambiguous multi-repo requests fall back to the primary repository", () => {
  const request = "Please improve the product copy and keep existing behaviour.";
  assert.deepEqual(pickedRepos(request, dualRepos), ["example/acme-api", "example/acme-web"]);
  assert.equal(resolvePlanTarget(request, dualRepos).targetRepo, "example/acme-api");
  assert.equal(resolvePlanTarget(request, dualRepos).targetProductId, "acme-api");
  assert.deepEqual(resolvePlanTarget(request, dualRepos).repos.map((repo) => repo.repo), ["example/acme-api"]);
  assert.deepEqual(selectDeliveryRepos("anything", [dualRepos[1]!]).map((repo) => repo.repo), ["example/acme-web"]);
});

test("NestJS Engineer instructions cover package imports, strict DTOs, and POST 201", async () => {
  const instructions = nestjsAdapter.engineerInstructions().join("\n");
  assert.match(instructions, /package\.json/);
  assert.match(instructions, /class-validator/);
  assert.match(instructions, /class-transformer/);
  assert.match(instructions, /BadRequestException/);
  assert.match(instructions, /interface/);
  assert.match(instructions, /!:/);
  assert.match(instructions, /TS2564/);
  assert.match(instructions, /@Post\(\)/);
  assert.match(instructions, /\b201\b/);
  assert.match(instructions, /@HttpCode\(200\)/);

  const checkout = mkdtempSync(join(tmpdir(), "trio-220-nest-prompt-"));
  const prompts: string[] = [];
  try {
    writeFileSync(join(checkout, "nest-cli.json"), `${JSON.stringify({ sourceRoot: "src" })}\n`);
    writeFileSync(
      join(checkout, "package.json"),
      `${JSON.stringify({ dependencies: { "@nestjs/core": "11.1.9" }, scripts: { test: "node --test" } })}\n`,
    );
    mkdirSync(join(checkout, "src"), { recursive: true });
    writeFileSync(join(checkout, "src/app.module.ts"), "export class AppModule {}\n");
    await generateProduct({
      checkout,
      team: "team-a",
      title: "Add POST /api/v1/verify for catalog checks.",
      stack: "nestjs",
      provider: {
        id: "openai-compatible",
        modelId: "stub-engineer",
        async complete(request) {
          prompts.push(request.message);
          return "not-a-manifest";
        },
      },
    });
    const prompt = prompts[0] ?? "";
    assert.match(prompt, /class-validator/);
    assert.match(prompt, /class-transformer/);
    assert.match(prompt, /BadRequestException/);
    assert.match(prompt, /TS2564/);
    assert.match(prompt, /@Post\(\)/);
    assert.match(prompt, /\b201\b/);
    assert.match(prompt, /@HttpCode\(200\)/);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test("repairHints cover class-validator, TS2564, and POST 201 mismatches", () => {
  const missingValidator = repairHints("Error [ERR_MODULE_NOT_FOUND]: Cannot find module 'class-validator'");
  assert.equal(
    missingValidator.some((hint) => /class-validator|class-transformer/i.test(hint) && /BadRequestException/.test(hint)),
    true,
  );
  assert.equal(missingValidator.every((hint) => !hint.includes("\n")), true);

  const missingTransformer = repairHints("error TS2307: Cannot find module 'class-transformer' or its corresponding type declarations.");
  assert.equal(
    missingTransformer.some((hint) => /plain TypeScript|BadRequestException/i.test(hint)),
    true,
  );

  const strictDto = repairHints("src/verify.dto.ts(3,3): error TS2564: Property 'query' has no initializer and is not definitely assigned in the constructor.");
  assert.equal(
    strictDto.some((hint) => /interface/i.test(hint) && /!:|\?/.test(hint)),
    true,
  );
  assert.equal(strictDto.every((hint) => !hint.includes("\n")), true);

  const created = repairHints("AssertionError [ERR_ASSERTION]: 201 !== 200\n    at TestContext.<anonymous> (tests/verify.test.js:18:10)");
  assert.equal(
    created.some((hint) => /@Post\(\)/.test(hint) && /\b201\b/.test(hint) && /@HttpCode\(200\)/.test(hint)),
    true,
  );

  const expectedOk = repairHints("not ok 1 - POST /api/v1/verify\n  expected: 200\n  actual: 201");
  assert.equal(
    expectedOk.some((hint) => /\b201\b/.test(hint) && /@HttpCode\(200\)/.test(hint)),
    true,
  );

  assert.deepEqual(repairHints("ordinary assertion failed"), []);
});

test("githubIssueTitle skips greeting-only sentences and advances to the feature sentence", () => {
  const greetings = [
    "Hi team-a team. Add lookup search for phone, domain, and sender.",
    "Hi team. Add lookup search for phone, domain, and sender.",
    "Hello team. Add lookup search for phone, domain, and sender.",
    "Hey team-a team. Add lookup search for phone, domain, and sender.",
    "Good morning team. Add lookup search for phone, domain, and sender.",
    "Morning. Add lookup search for phone, domain, and sender.",
    "Hi. Add lookup search for phone, domain, and sender.",
  ];
  for (const goal of greetings) {
    const title = githubIssueTitle(goal, "");
    assert.match(title, /lookup search/i);
    assert.equal(/^(?:hi|hello|hey|good morning|morning)\b/i.test(title), false);
    assert.equal(title.length <= 80, true);
  }

  const fromPlan = githubIssueTitle(
    "Hi team-a team. Please open the GitHub issue.",
    "Add lookup search for phone, domain, and sender.",
  );
  assert.equal(fromPlan, "Add lookup search for phone, domain, and sender");
});

test("githubIssueTitle trims long titles at a word boundary and drops dangling words", () => {
  const goal =
    "Add a lookup search UI for catalog record verification across phone domain and sender channels in the customer portal.";
  const title = githubIssueTitle(goal, "");
  assert.equal(title.length <= 80, true);
  assert.equal(/\s(?:in|for|to|of|with|on|at|by|from|and|or|the|a|an)$/i.test(title), false);
  assert.equal(/[A-Za-z]$/.test(title) || /[0-9]$/.test(title), true);
  assert.match(title, /lookup search UI/i);
  assert.equal(title.endsWith(" UI in"), false);
  assert.equal(/\bin$/i.test(title), false);

  const clipped = githubIssueTitle(
    "Ship the catalog lookup search UI in the Next.js customer portal for phone and domain queries.",
    "",
  );
  assert.equal(clipped.length <= 80, true);
  assert.equal(/\s(?:in|for|to|of|with|on|at|by|from|and|or|the|a|an)$/i.test(clipped), false);
  assert.equal(clipped.includes("  "), false);
});

test("@a2a-js/sdk stays pinned at ^0.3.14", () => {
  const manifest = JSON.parse(
    readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../agent-runtime/package.json"), "utf8"),
  ) as { dependencies?: Record<string, string> };
  assert.equal(manifest.dependencies?.["@a2a-js/sdk"], "^0.3.14");
});
