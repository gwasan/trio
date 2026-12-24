import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { openTeamStore } from "../../team-store/src/index.ts";
import type { ModelProvider } from "../../model-provider/src/index.ts";
import { CHAT_MAX_TOKENS, handleChat, parseModelChat } from "../src/engine.ts";
import { optionCardSchema } from "../src/schema.ts";

process.env.TRIO_DELIVERY_MODE = "local";

function stubProvider(
  reply: (message: string) => string,
  seenTokens: number[] = [],
): ModelProvider {
  return {
    id: "openai-compatible",
    modelId: "stub-chat",
    async complete(request) {
      if (request.maxTokens !== undefined) seenTokens.push(request.maxTokens);
      return reply(request.message);
    },
  };
}

test("team chat calls the model with team context and returns a domain-aware reply plus ranked cards", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "trio-chat-model-"));
  const store = openTeamStore({ team: "lookup", dataDir });
  const seen: string[] = [];
  const seenTokens: number[] = [];
  try {
    const ctx = {
      team: "lookup",
      store,
      teams: ["lookup", "verification"],
      targetRepos: [{ name: "shop", repo: "example/shop", defaultBranch: "main" }],
      provider: stubProvider((message) => {
        seen.push(message);
        return JSON.stringify({
          reply: "Lookup can search contacts by phone number and show the matching customer first.",
          diagram: "flowchart LR\nCustomer-->Lookup",
          options: [
            { id: "approve-build", label: "Approve lookup phone search", detail: "Recommended. Build the lookup search." },
            { id: "adjust-scope", label: "Narrow to exact phone match", detail: "Keep chatting to narrow the request." },
            { id: "hold", label: "Hold for now", detail: "Save the plan without starting work." },
          ],
        });
      }, seenTokens),
    };
    await handleChat(ctx, "chief-of-staff", "Add a receipt note on the fare");
    await handleChat(ctx, "chief-of-staff", "How should lookup search contacts?");
    const messages = store.listMessages("chief-of-staff");
    const last = messages.filter((message) => message.role === "assistant").at(-1);
    assert.ok(last !== undefined);
    assert.match(last.text, /search contacts by phone/i);
    assert.match(last.text, /flowchart LR/);
    const card = optionCardSchema.parse(last.blocks.find((block) => block.kind === "option-card")?.payload);
    assert.equal(card.options[0]?.rank, 1);
    assert.equal(card.options[0]?.recommended, true);
    assert.equal(card.options[0]?.id, "approve-build");
    assert.match(card.options[0]?.label ?? "", /lookup phone search/i);
    assert.equal(seen.length >= 2, true);
    assert.match(seen[1] ?? "", /lookup/i);
    assert.match(seen[1] ?? "", /example\/shop/);
    assert.match(seen[1] ?? "", /Add a receipt note on the fare/);
    assert.match(seen[1] ?? "", /2-3 concise sentences/);
    assert.match(seen[1] ?? "", /under 180 characters/);
    assert.equal(CHAT_MAX_TOKENS >= 4096, true);
    assert.equal(seenTokens.every((value) => value >= 4096), true);
  } finally {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("engineer and custom bots also call the configured model", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "trio-chat-bot-"));
  const store = openTeamStore({ team: "lookup", dataDir });
  try {
    store.upsertBot({
      id: "site-reliability",
      role: "Site reliability bot",
      skills: "Watch incidents.",
      tools: ["logs"],
      triggers: ["alert"],
      limits: "Recommend only.",
    });
    const ctx = {
      team: "lookup",
      store,
      teams: ["lookup"],
      targetRepos: [{ name: "shop", repo: "example/shop", defaultBranch: "main" }],
      provider: stubProvider((message) => `Model reply for lookup: ${message.slice(0, 40)}`),
    };
    await handleChat(ctx, "engineer", "What files should the lookup service expose?");
    await handleChat(ctx, "site-reliability", "Any open incidents?");
    const engineer = store.listMessages("engineer").find((message) => message.role === "assistant");
    const custom = store.listMessages("site-reliability").find((message) => message.role === "assistant");
    assert.match(engineer?.text ?? "", /Model reply for lookup/);
    assert.match(custom?.text ?? "", /Model reply for lookup/);
  } finally {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("a json-fenced chief reply with a nested mermaid fence still produces ranked option cards", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "trio-chat-mermaid-"));
  const store = openTeamStore({ team: "lookup", dataDir });
  try {
    const payload = {
      reply: "Lookup can search contacts three ways.",
      diagram: "```mermaid\nflowchart LR\nCustomer-->Lookup\n```",
      options: [
        { id: "approve-build", label: "Approve lookup search", detail: "Recommended. Build the search." },
        { id: "adjust-scope", label: "Narrow the search", detail: "Keep chatting to narrow the request." },
        { id: "hold", label: "Hold for now", detail: "Save the plan without starting work." },
      ],
    };
    const ctx = {
      team: "lookup",
      store,
      teams: ["lookup", "verification"],
      targetRepos: [{ name: "shop", repo: "example/shop", defaultBranch: "main" }],
      provider: stubProvider(() => `\`\`\`json\n${JSON.stringify(payload, null, 2)}\n\`\`\``),
    };
    await handleChat(ctx, "chief-of-staff", "How should lookup search contacts?");
    const last = store.listMessages("chief-of-staff").filter((message) => message.role === "assistant").at(-1);
    assert.ok(last !== undefined);
    assert.match(last.text, /search contacts three ways/i);
    assert.equal(last.text.includes("```json"), false);
    assert.equal([...last.text.matchAll(/```mermaid/g)].length, 1);
    assert.equal(last.text.includes("```mermaid\n```mermaid"), false);
    assert.match(last.text, /Approve lookup search/);
    assert.match(last.text, /Narrow the search/);
    assert.match(last.text, /Hold for now/);
    assert.match(last.text, /Recommended\. Build the search/);
    const card = optionCardSchema.parse(last.blocks.find((block) => block.kind === "option-card")?.payload);
    assert.equal(card.options.length, 3);
    assert.equal(card.options[0]?.id, "approve-build");
    assert.equal(card.options[0]?.rank, 1);
    assert.equal(card.options[0]?.recommended, true);
    assert.match(card.options[0]?.label ?? "", /lookup search/i);
  } finally {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("a truncated chief JSON reply salvages prose and complete options instead of raw braces", async () => {
  const truncated = `\`\`\`json
{
  "reply": "Lookup can search contacts by phone and show the matching customer first.",
  "diagram": "flowchart LR\\nCustomer-->Lookup",
  "options": [
    { "id": "approve-build", "label": "Approve lookup phone search", "detail": "Recommended. Build the lookup search." },
    { "id": "adjust-scope", "label": "Narrow to exact phone match", "detail": "Keep chatting to narrow the request." },
    { "id": "hold", "label": "Hold for now", "detail": "Save the plan without starting work."
`;
  const salvaged = parseModelChat(truncated);
  assert.match(salvaged.reply, /search contacts by phone/i);
  assert.equal(salvaged.reply.includes("```json"), false);
  assert.equal(salvaged.reply.includes("{"), false);
  assert.equal((salvaged.options ?? []).length, 2);
  assert.equal(salvaged.options?.[0]?.id, "approve-build");

  const dataDir = mkdtempSync(join(tmpdir(), "trio-chat-truncated-"));
  const store = openTeamStore({ team: "lookup", dataDir });
  try {
    const ctx = {
      team: "lookup",
      store,
      teams: ["lookup", "verification"],
      targetRepos: [{ name: "shop", repo: "example/shop", defaultBranch: "main" }],
      provider: stubProvider(() => truncated),
    };
    await handleChat(ctx, "chief-of-staff", "How should lookup search contacts?");
    const last = store.listMessages("chief-of-staff").filter((message) => message.role === "assistant").at(-1);
    assert.ok(last !== undefined);
    assert.match(last.text, /search contacts by phone/i);
    assert.equal(last.text.includes("```json"), false);
    assert.equal(/^\s*\{/.test(last.text), false);
    const card = optionCardSchema.parse(last.blocks.find((block) => block.kind === "option-card")?.payload);
    assert.equal(card.options[0]?.id, "approve-build");
    assert.equal(card.options.length, 2);
  } finally {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("chat falls back to the deterministic reply when no model provider is configured", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "trio-chat-fallback-"));
  const store = openTeamStore({ team: "payments", dataDir });
  try {
    const ctx = {
      team: "payments",
      store,
      teams: ["payments", "orders"],
      targetRepos: [{ name: "shop", repo: "example/shop", defaultBranch: "main" }],
    };
    await handleChat(ctx, "chief-of-staff", "Add a receipt note on the fare");
    const feature = store.listMessages("chief-of-staff").find((message) => message.role === "assistant");
    assert.equal(feature?.text, "I drafted a short plan with acceptance criteria.");
    const card = optionCardSchema.parse(feature?.blocks.find((block) => block.kind === "option-card")?.payload);
    assert.equal(card.options[0]?.id, "approve-build");
    await handleChat(ctx, "engineer", "status?");
    const engineer = store.listMessages("engineer").find((message) => message.role === "assistant");
    assert.equal(engineer?.text, "engineer recorded the request and will report through this team's chat.");
  } finally {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("a failing model falls back without stalling the chat turn", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "trio-chat-error-"));
  const store = openTeamStore({ team: "payments", dataDir });
  try {
    const ctx = {
      team: "payments",
      store,
      teams: ["payments"],
      targetRepos: [{ name: "shop", repo: "example/shop", defaultBranch: "main" }],
      provider: {
        id: "bedrock" as const,
        modelId: "openai.gpt-oss-20b-1:0",
        async complete() {
          throw new Error("Fix: Bedrock returned 429.");
        },
      },
    };
    const started = Date.now();
    await handleChat(ctx, "chief-of-staff", "What should we do next?");
    assert.equal(Date.now() - started < 2000, true);
    const reply = store.listMessages("chief-of-staff").find((message) => message.role === "assistant");
    assert.equal(reply?.text, "Tell me the feature to build, a specialist bot to add, or a cross-team handoff to write.");
  } finally {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
