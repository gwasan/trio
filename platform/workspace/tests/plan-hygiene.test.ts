import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { openTeamStore } from "../../team-store/src/index.ts";
import type { ModelProvider } from "../../model-provider/src/index.ts";
import { handleChat, handleSelect, snapshot } from "../src/engine.ts";
import { customerFlowMermaid } from "../src/graph.ts";
import { optionCardSchema } from "../src/schema.ts";

process.env.TRIO_DELIVERY_MODE = "local";

function stubProvider(reply: (message: string) => string): ModelProvider {
  return {
    id: "openai-compatible",
    modelId: "stub-chat",
    async complete() {
      return reply("");
    },
  };
}

test("plan chat prose strips mermaid fences and ranked plan lists when option cards render", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "trio-plan-hygiene-"));
  const store = openTeamStore({ team: "lookup", dataDir });
  try {
    const ctx = {
      team: "lookup",
      store,
      teams: ["lookup"],
      targetRepos: [{ name: "shop", repo: "example/shop", defaultBranch: "main" }],
      provider: stubProvider(() =>
        JSON.stringify({
          reply: "Lookup can search contacts.\n\n```mermaid\nflowchart LR\nCustomer-->Lookup\n```\n\nRanked plans:\n1. Minimal MVP: no backend\n2. Full lookup",
          diagram: "```mermaid\nflowchart LR\nCustomer-->Lookup\n```",
          options: [
            { id: "minimal-mvp", label: "Minimal MVP: no backend", detail: "Ship a static page only." },
            { id: "approve-build", label: "Full lookup with backend", detail: "Recommended. Build search, API, tests, and Dockerfile." },
            { id: "hold", label: "Hold for now", detail: "Save the plan without starting work." },
          ],
        }),
      ),
    };
    await handleChat(ctx, "chief-of-staff", "Build a contact lookup web app with a backend search API");
    const last = store.listMessages("chief-of-staff").filter((message) => message.role === "assistant").at(-1);
    assert.ok(last !== undefined);
    assert.equal(last.text.includes("```mermaid"), false);
    assert.equal(/Ranked plans:/i.test(last.text), false);
    assert.equal(/^\s*1\.\s+Minimal MVP/m.test(last.text), false);
    const card = optionCardSchema.parse(last.blocks.find((block) => block.kind === "option-card")?.payload);
    assert.equal(card.options[0]?.rank, 1);
    assert.equal(card.options[0]?.recommended, true);
    assert.equal(/minimal mvp|no backend/i.test(card.options[0]?.label ?? ""), false);
    assert.match(card.options[0]?.label ?? "", /full lookup|backend|approve/i);
  } finally {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("customer-first mermaid starts at Customer on the left", () => {
  const diagram = customerFlowMermaid({
    team: "lookup",
    title: "Contact lookup",
    repos: [{ name: "shop", repo: "example/shop", defaultBranch: "main" }],
  });
  assert.match(diagram, /^flowchart LR/);
  assert.match(diagram, /Customer/);
  const customerAt = diagram.indexOf("Customer");
  const folderAt = diagram.search(/\b(apps\/|platform\/|src\/)/);
  assert.equal(customerAt >= 0, true);
  assert.equal(folderAt === -1 || customerAt < folderAt, true);
  assert.equal(diagram.includes("quality-assurance"), false);
});

test("after QA pass the chief emits a Customer-first mermaid flow", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "trio-plan-complete-"));
  const store = openTeamStore({ team: "payments", dataDir });
  try {
    const ctx = {
      team: "payments",
      store,
      targetRepos: [{ name: "shop", repo: "example/shop", defaultBranch: "main" }],
    };
    await handleChat(ctx, "chief-of-staff", "Add a receipt note on the fare");
    const card = optionCardSchema.parse(
      store.listMessages("chief-of-staff").flatMap((message) => message.blocks).find((block) => block.kind === "option-card")?.payload,
    );
    await handleSelect(ctx, "chief-of-staff", { cardId: card.id, optionIds: ["approve-build"] });
    const passed = store.listMessages("chief-of-staff").filter((message) => message.role === "assistant").at(-1);
    assert.ok(passed !== undefined);
    assert.match(passed.text, /```mermaid/);
    assert.match(passed.text, /flowchart LR/);
    assert.match(passed.text, /Customer/);
    assert.equal(/apps\/|platform\/workspace|agent directory/i.test(passed.text), false);
    const graph = passed.blocks.find((block) => block.kind === "flow-preview")?.payload as { nodes?: { id?: string; title?: string; path?: string }[] };
    assert.equal(graph?.nodes?.[0]?.id, "customer");
    assert.equal(graph?.nodes?.some((node) => node.path === "web" || node.path === "api"), false);
    const tab = snapshot(ctx);
    assert.equal(tab.graph.nodes[0]?.id, "customer");
    assert.equal(tab.graph.nodes.some((node) => node.title === "GET /health"), true);
    assert.equal(tab.graph.nodes.some((node) => node.path === "web" || node.path === "api" || node.type === "agent"), false);
    assert.equal(tab.graph.nodes.some((node) => /apps\/|platform\//.test(node.path ?? "")), false);
  } finally {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
