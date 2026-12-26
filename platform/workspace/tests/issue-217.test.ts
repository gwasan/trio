import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { openWorkspaceMemory } from "../../team-store/src/workspace-memory.ts";
import { CHARTER_SLOTS, writeCharterSlot } from "../src/charter.ts";
import { githubIssueTitle } from "../src/delivery.ts";
import { generateProduct, repairHints } from "../src/generate.ts";
import { productCharterProblems, productGateScript } from "../src/product-gate.ts";

const PRODUCT_NAME = "Northwind Lookup";
const PLAN_REQUEST = "Please put the plan for the stateless official-contact lookup endpoint up so I can approve it.";

function writeCheckoutFile(root: string, relativePath: string, content: string): void {
  const path = join(root, relativePath);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function seedCharter(root: string): void {
  writeCheckoutFile(
    root,
    ".trio/charter.json",
    `${JSON.stringify({ slots: [{ type: "ProductCharter", title: "Product name", content: PRODUCT_NAME }] }, null, 2)}\n`,
  );
}

function unnamedCheckout(root: string): void {
  writeCheckoutFile(root, "package.json", `${JSON.stringify({ name: "lookup-api", description: "lookup service" }, null, 2)}\n`);
  writeCheckoutFile(root, "openapi.json", `${JSON.stringify({ openapi: "3.0.3", info: { title: "Lookup API" } }, null, 2)}\n`);
  writeCheckoutFile(root, "src/app.controller.ts", 'export class AppController { health() { return { status: "ok" }; } }\n');
  writeCheckoutFile(root, "public/index.html", "<!doctype html><html lang=\"en\"><head><title>Lookup</title></head><body><main>Lookup</main></body></html>\n");
  seedCharter(root);
}

test("product-name gate failure names the scanned files and fields", () => {
  const root = mkdtempSync(join(tmpdir(), "trio-217-gate-"));
  try {
    unnamedCheckout(root);
    const problems = productCharterProblems(root);
    assert.equal(problems.length, 1);
    const message = problems[0] ?? "";
    assert.match(message, /include the resolved product name Northwind Lookup in the product/);
    assert.match(message, /openapi\.json/);
    assert.match(message, /info\.title/);
    assert.match(message, /package\.json/);
    assert.match(message, /description or name/);
    assert.match(message, /src\//);
    assert.match(message, /HTML page title/);
    const generated = productGateScript("nestjs");
    assert.match(generated, /include the resolved product name/);
    assert.match(generated, /openapi\.json \(info\.title\)/);
    assert.match(generated, /package\.json \(description or name\)/);
    assert.match(generated, /src\/ controller or page text/);
    assert.match(generated, /HTML page title/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("product-name gate accepts the name in openapi.json, package.json, src, or a page title", () => {
  const cases: { path: string; content: string }[] = [
    { path: "openapi.json", content: `${JSON.stringify({ openapi: "3.0.3", info: { title: PRODUCT_NAME } }, null, 2)}\n` },
    { path: "package.json", content: `${JSON.stringify({ name: "lookup-api", description: PRODUCT_NAME }, null, 2)}\n` },
    { path: "src/app.controller.ts", content: `export class AppController { title = "${PRODUCT_NAME}"; }\n` },
    {
      path: "public/index.html",
      content: `<!doctype html><html lang="en"><head><title>${PRODUCT_NAME}</title></head><body><main>${PRODUCT_NAME}</main></body></html>\n`,
    },
  ];
  for (const item of cases) {
    const root = mkdtempSync(join(tmpdir(), "trio-217-named-"));
    try {
      unnamedCheckout(root);
      writeCheckoutFile(root, item.path, item.content);
      assert.deepEqual(productCharterProblems(root), []);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("Engineer prompt reminds the model to include the resolved product name", async () => {
  const checkout = mkdtempSync(join(tmpdir(), "trio-217-prompt-"));
  const dataDir = mkdtempSync(join(tmpdir(), "trio-217-prompt-data-"));
  const prompts: string[] = [];
  const memory = openWorkspaceMemory({ dataDir });
  try {
    writeCheckoutFile(checkout, "README.md", "lookup\n");
    const slot = CHARTER_SLOTS.find((item) => item.nodeKey === "charter:product-name");
    assert.notEqual(slot, undefined);
    if (slot === undefined) return;
    writeCharterSlot(memory, { team: "lookup", slot, content: PRODUCT_NAME, sourceRef: "chat:lookup" });
    memory.close();
    await generateProduct({
      checkout,
      team: "lookup",
      title: "Add GET /api/v1/lookup for official contact verification.",
      dataDir,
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
    assert.match(prompt, /Resolved workspace charter/);
    assert.match(prompt, /Northwind Lookup/);
    assert.match(prompt, /Include the resolved product name Northwind Lookup/);
    assert.match(prompt, /openapi\.json/);
    assert.match(prompt, /package\.json/);
    assert.match(prompt, /src\//);
    assert.match(prompt, /HTML page title/);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("repair hints name product-name files and the NestJS dist path", () => {
  const named = repairHints(`Fix: include the resolved product name ${PRODUCT_NAME} in the product.`);
  assert.equal(named.length, 1);
  assert.match(named[0] ?? "", /openapi\.json/);
  assert.match(named[0] ?? "", /package\.json/);
  assert.match(named[0] ?? "", /src\//);
  assert.match(named[0] ?? "", /Northwind Lookup/);
  assert.equal((named[0] ?? "").includes("\n"), false);

  const nestMissing = repairHints("Error [ERR_MODULE_NOT_FOUND]: Cannot find module '../dist/src/app.module'");
  assert.equal(
    nestMissing.some((hint) => hint === "Hint: nest build emits src/app.module.ts to dist/app.module.js, not dist/src/app.module.js."),
    true,
  );
  assert.equal(nestMissing.every((hint) => !hint.includes("\n")), true);

  const cjsMissing = repairHints("Error: Cannot find module '../dist/src/app.module'\ncode: 'MODULE_NOT_FOUND'");
  assert.equal(
    cjsMissing.some((hint) => /dist\/app\.module\.js, not dist\/src\/app\.module\.js/.test(hint)),
    true,
  );

  const ordinary = repairHints("Error [ERR_MODULE_NOT_FOUND]: Cannot find module '../dist/app.module'");
  assert.equal(
    ordinary.some((hint) => /dist\/src\/app\.module\.js/.test(hint)),
    false,
  );
  assert.deepEqual(repairHints("ordinary assertion failed"), []);
});

test("githubIssueTitle strips meta plan-request phrasing and approval clauses", () => {
  const title = githubIssueTitle(PLAN_REQUEST, "");
  assert.equal(title, "Stateless official-contact lookup endpoint");
  assert.equal(title.length <= 80, true);
  assert.equal(/please put the plan for/i.test(title), false);
  assert.equal(/so I/i.test(title), false);
  assert.equal(/approve/i.test(title), false);

  const variants = [
    "Please show the plan for the stateless official-contact lookup endpoint so I can review it.",
    "Please open the plan for the stateless official-contact lookup endpoint up so I can approve it.",
    "Show me the plan for the stateless official-contact lookup endpoint so I can review it.",
    "Can you put the plan for the stateless official-contact lookup endpoint up so I can approve it?",
    "Can you show the plan for the stateless official-contact lookup endpoint so I can review it",
    "Could you open the plan for the stateless official-contact lookup endpoint so I can approve it.",
  ];
  for (const goal of variants) {
    const picked = githubIssueTitle(goal, "");
    assert.equal(picked, "Stateless official-contact lookup endpoint");
    assert.equal(/please|can you|show me|plan for|so i can/i.test(picked), false);
  }

  const fromPlanLead = githubIssueTitle(PLAN_REQUEST, PLAN_REQUEST);
  assert.equal(fromPlanLead, "Stateless official-contact lookup endpoint");
});

test("@a2a-js/sdk stays pinned at ^0.3.14", () => {
  const manifest = JSON.parse(
    readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../agent-runtime/package.json"), "utf8"),
  ) as { dependencies?: Record<string, string> };
  assert.equal(manifest.dependencies?.["@a2a-js/sdk"], "^0.3.14");
});
