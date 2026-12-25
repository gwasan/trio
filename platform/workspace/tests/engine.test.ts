import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { openTeamStore } from "../../team-store/src/index.ts";
import { handleChat, handleSelect, snapshot } from "../src/engine.ts";
import { classifyIntent } from "../src/intent.ts";
import { optionCardSchema } from "../src/schema.ts";

process.env.TRIO_DELIVERY_MODE = "local";

function open(team: string) {
  const dataDir = mkdtempSync(join(tmpdir(), `trio-ws-${team}-`));
  const store = openTeamStore({ team, dataDir });
  return { dataDir, store };
}

test("plain-English feature requests produce a ranked plan card and persist the tap", async () => {
  const { dataDir, store } = open("payments");
  try {
    const ctx = {
      team: "payments",
      store,
      targetRepos: [{ name: "shop", repo: "example/shop", defaultBranch: "main" }],
    };
    await handleChat(ctx, "chief-of-staff", "Add a receipt note on the fare");
    const messages = store.listMessages("chief-of-staff");
    const cardBlock = messages.flatMap((message) => message.blocks).find((block) => block.kind === "option-card");
    assert.ok(cardBlock !== undefined);
    const card = optionCardSchema.parse(cardBlock.payload);
    assert.equal(card.options[0]?.id, "approve-build");
    assert.equal(card.options[0]?.recommended, true);
    assert.equal(card.options[0]?.rank, 1);
    await handleSelect(ctx, "chief-of-staff", { cardId: card.id, optionIds: ["approve-build"] });
    const after = snapshot(ctx, "chief-of-staff");
    assert.equal(after.approvals[0]?.optionIds[0], "approve-build");
    assert.equal(after.tasks.length > 0, true);
    assert.equal(after.tasks[0]?.qaVerdict, "pass");
    const deploy = after.messages.flatMap((message) => message.blocks).find((block) => block.kind === "option-card" && optionCardSchema.parse(block.payload).purpose === "deploy");
    assert.ok(deploy !== undefined);
    const deployCard = optionCardSchema.parse(deploy.payload);
    await handleSelect(ctx, "chief-of-staff", { cardId: deployCard.id, optionIds: ["merge-deploy"] });
    const done = snapshot(ctx, "chief-of-staff");
    assert.equal(done.tasks[0]?.status, "deployed");
    assert.equal(done.messages.some((message) => message.blocks.some((block) => block.kind === "completion")), true);
    const reopened = openTeamStore({ team: "payments", dataDir });
    try {
      assert.equal(reopened.listMessages("chief-of-staff").length, done.messages.length);
      assert.equal(reopened.listApprovals().length >= 2, true);
    } finally {
      reopened.close();
    }
  } finally {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("plain language custom bot setup persists only in that team store", async () => {
  const payments = open("payments");
  const orders = open("orders");
  try {
    const ctx = {
      team: "payments",
      store: payments.store,
      targetRepos: [{ name: "shop", repo: "example/shop", defaultBranch: "main" }],
    };
    assert.equal(classifyIntent("add a site reliability bot that watches incidents").kind, "custom-bot");
    await handleChat(ctx, "chief-of-staff", "add a site reliability bot that watches incidents");
    const cardBlock = payments.store.listMessages("chief-of-staff").flatMap((message) => message.blocks).find((block) => block.kind === "option-card");
    const card = optionCardSchema.parse(cardBlock?.payload);
    assert.equal(card.purpose, "custom-bot");
    await handleSelect(ctx, "chief-of-staff", { cardId: card.id, optionIds: ["approve-bot"] });
    const custom = payments.store.listBots().filter((bot) => !["chief-of-staff", "engineer", "quality-assurance", "compliance-sre"].includes(bot.id));
    assert.equal(custom.length, 1);
    assert.match(custom[0]?.role ?? "", /reliability/i);
    assert.equal(orders.store.listBots().length, 0);
  } finally {
    payments.store.close();
    orders.store.close();
    rmSync(payments.dataDir, { recursive: true, force: true });
    rmSync(orders.dataDir, { recursive: true, force: true });
  }
});

test("written handoff approval records an issue and stays out of the other team chat", async () => {
  const payments = open("payments");
  const orders = open("orders");
  try {
    const ctx = {
      team: "payments",
      store: payments.store,
      targetRepos: [{ name: "shop", repo: "example/shop", defaultBranch: "main" }],
      teams: ["payments", "orders"],
    };
    await handleChat(ctx, "chief-of-staff", "Need a cross-team handoff to orders for the receipt contract");
    const card = optionCardSchema.parse(
      payments.store.listMessages("chief-of-staff").flatMap((message) => message.blocks).find((block) => block.kind === "option-card")?.payload,
    );
    await handleSelect(ctx, "chief-of-staff", { cardId: card.id, optionIds: ["approve-handoff"] });
    assert.equal(payments.store.listHandoffs()[0]?.targetTeam, "orders");
    assert.match(payments.store.listHandoffs()[0]?.issueUrl ?? "", /handoff|github|local/);
    assert.equal(orders.store.listMessages().length, 0);
    const graph = snapshot(ctx).graph;
    assert.equal(graph.nodes[0]?.id, "customer");
    assert.equal(graph.nodes.some((node) => node.type === "handoff"), true);
  } finally {
    payments.store.close();
    orders.store.close();
    rmSync(payments.dataDir, { recursive: true, force: true });
    rmSync(orders.dataDir, { recursive: true, force: true });
  }
});

test("a written handoff to the verification team renders the handoff card on the first turn", async () => {
  const lookup = open("lookup");
  try {
    const ctx = {
      team: "lookup",
      store: lookup.store,
      targetRepos: [{ name: "shop", repo: "example/shop", defaultBranch: "main" }],
      teams: ["lookup", "verification", "alerts"],
    };
    await handleChat(ctx, "chief-of-staff", "Need a written handoff to the verification team for the lookup contract");
    const card = optionCardSchema.parse(
      lookup.store.listMessages("chief-of-staff").flatMap((message) => message.blocks).find((block) => block.kind === "option-card")?.payload,
    );
    assert.equal(card.purpose, "handoff");
    assert.equal(card.context?.needsTarget, undefined);
    assert.equal(card.context?.targetTeam, "verification");
    const reply = lookup.store.listMessages("chief-of-staff").find((message) => message.role === "assistant");
    assert.equal(reply?.text.includes("Name the other team"), false);
  } finally {
    lookup.store.close();
    rmSync(lookup.dataDir, { recursive: true, force: true });
  }
});

test("a long product brief that mentions handoff still plans, and Skip does not store skip as the target team", async () => {
  const lookup = open("lookup");
  try {
    const ctx = {
      team: "lookup",
      store: lookup.store,
      targetRepos: [{ name: "trio-demo-truecontact", repo: "example/trio-demo-truecontact", defaultBranch: "main" }],
      teams: ["lookup", "verification"],
    };
    await handleChat(
      ctx,
      "chief-of-staff",
      "Build a mobile-first contact lookup web app for customers. Customers search by phone or email and see verified contact cards. When identity checks are required, the lookup team should use a written cross-team handoff to verification. Include a Dockerfile, automated tests, and a health endpoint.",
    );
    const plan = optionCardSchema.parse(
      lookup.store.listMessages("chief-of-staff").flatMap((message) => message.blocks).find((block) => block.kind === "option-card")?.payload,
    );
    assert.equal(plan.purpose, "plan");
    assert.equal(plan.options[0]?.id, "approve-build");

    await handleChat(ctx, "chief-of-staff", "Need a cross-team handoff for the lookup contract");
    const target = optionCardSchema.parse(
      lookup.store
        .listMessages("chief-of-staff")
        .flatMap((message) => message.blocks)
        .filter((block) => block.kind === "option-card")
        .at(-1)?.payload,
    );
    assert.equal(target.context?.needsTarget, true);
    await handleSelect(ctx, "chief-of-staff", { cardId: target.id, optionIds: [], skip: true });
    const after = lookup.store.listMessages("chief-of-staff").filter((message) => message.role === "assistant").at(-1);
    assert.equal(after?.text, "Skipped. Nothing changed.");
    assert.equal(lookup.store.listHandoffs().some((item) => item.targetTeam === "skip"), false);
    const nextHandoff = lookup.store
      .listMessages("chief-of-staff")
      .flatMap((message) => message.blocks)
      .filter((block) => block.kind === "handoff")
      .map((block) => block.payload as { targetTeam?: string });
    assert.equal(nextHandoff.some((item) => item.targetTeam === "skip"), false);
  } finally {
    lookup.store.close();
    rmSync(lookup.dataDir, { recursive: true, force: true });
  }
});

test("adjust scope presents a stepped ranked card and returns a new plan", async () => {
  const { dataDir, store } = open("payments");
  try {
    const ctx = {
      team: "payments",
      store,
      targetRepos: [{ name: "shop", repo: "example/shop", defaultBranch: "main" }],
    };
    await handleChat(ctx, "chief-of-staff", "Add a receipt note on the fare");
    const plan = optionCardSchema.parse(
      store.listMessages("chief-of-staff").flatMap((message) => message.blocks).find((block) => block.kind === "option-card")?.payload,
    );
    await handleSelect(ctx, "chief-of-staff", { cardId: plan.id, optionIds: ["adjust-scope"] });
    const stepped = optionCardSchema.parse(
      store
        .listMessages("chief-of-staff")
        .flatMap((message) => message.blocks)
        .filter((block) => block.kind === "option-card")
        .at(-1)?.payload,
    );
    assert.equal(stepped.mode, "stepped");
    assert.equal((stepped.steps ?? []).length, 2);
    await handleSelect(ctx, "chief-of-staff", { cardId: stepped.id, optionIds: ["customer", "safe"] });
    const nextPlan = optionCardSchema.parse(
      store
        .listMessages("chief-of-staff")
        .flatMap((message) => message.blocks)
        .filter((block) => block.kind === "option-card")
        .at(-1)?.payload,
    );
    assert.equal(nextPlan.purpose, "plan");
    assert.equal(nextPlan.options[0]?.recommended, true);
  } finally {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
