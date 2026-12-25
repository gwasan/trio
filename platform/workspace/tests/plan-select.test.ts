import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { openTeamStore } from "../../team-store/src/index.ts";
import type { ModelProvider } from "../../model-provider/src/index.ts";
import { start } from "../../portal/src/server.ts";
import { handleChat, handleSelect, snapshot } from "../src/engine.ts";
import { optionCardSchema } from "../src/schema.ts";

process.env.TRIO_DELIVERY_MODE = "local";

const rankedPlan = {
  reply: "Lookup can ship a full demo with tests and Docker.",
  options: [
    { id: "1", label: "Full Demo with Tests & Docker", detail: "Build the lookup app, tests, and Dockerfile." },
    { id: "full-demo", label: "Full Demo follow-up", detail: "Keep the full demo scope with tests and Docker." },
    { id: "hold", label: "Hold for now", detail: "Save the plan without starting work." },
  ],
};

function stubProvider(reply: string): ModelProvider {
  return {
    id: "openai-compatible",
    modelId: "stub-chat",
    async complete() {
      return reply;
    },
  };
}

function planCardFrom(store: ReturnType<typeof openTeamStore>) {
  return optionCardSchema.parse(
    store
      .listMessages("chief-of-staff")
      .flatMap((message) => message.blocks)
      .find((block) => block.kind === "option-card")?.payload,
  );
}

test("selecting a model-generated ranked plan option starts the Engineer build", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "trio-plan-select-"));
  const store = openTeamStore({ team: "lookup", dataDir });
  try {
    const ctx = {
      team: "lookup",
      store,
      teams: ["lookup"],
      targetRepos: [{ name: "shop", repo: "example/shop", defaultBranch: "main" }],
      provider: stubProvider(JSON.stringify(rankedPlan)),
    };
    await handleChat(ctx, "chief-of-staff", "Build a contact lookup web app with tests and Docker");
    const card = planCardFrom(store);
    assert.equal(card.purpose, "plan");
    assert.equal(card.options.some((option) => option.id === "1"), true);
    assert.equal(card.options.some((option) => option.id === "full-demo"), true);
    await handleSelect(ctx, "chief-of-staff", { cardId: card.id, optionIds: ["1"] });
    const after = snapshot(ctx, "chief-of-staff");
    assert.equal(after.tasks.length > 0, true);
    assert.equal(after.messages.some((message) => message.text === "Recorded 1."), false);
    assert.equal(
      after.messages.some((message) => message.text.includes("Engineer is working")),
      true,
    );
    assert.match(after.tasks[0]?.title ?? "", /Full Demo with Tests & Docker/);
  } finally {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("selecting full-demo on a ranked plan card starts the Engineer build", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "trio-plan-full-demo-"));
  const store = openTeamStore({ team: "lookup", dataDir });
  try {
    const ctx = {
      team: "lookup",
      store,
      teams: ["lookup"],
      targetRepos: [{ name: "shop", repo: "example/shop", defaultBranch: "main" }],
      provider: stubProvider(JSON.stringify(rankedPlan)),
    };
    await handleChat(ctx, "chief-of-staff", "Build a contact lookup web app with tests and Docker");
    const card = planCardFrom(store);
    await handleSelect(ctx, "chief-of-staff", { cardId: card.id, optionIds: ["full-demo"] });
    const after = snapshot(ctx, "chief-of-staff");
    assert.equal(after.tasks.length > 0, true);
    assert.equal(after.messages.some((message) => message.text === "Recorded full-demo."), false);
    assert.match(after.tasks[0]?.title ?? "", /Full Demo follow-up/);
  } finally {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("hold on a ranked plan card does not start the Engineer build", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "trio-plan-hold-"));
  const store = openTeamStore({ team: "lookup", dataDir });
  try {
    const ctx = {
      team: "lookup",
      store,
      teams: ["lookup"],
      targetRepos: [{ name: "shop", repo: "example/shop", defaultBranch: "main" }],
      provider: stubProvider(
        JSON.stringify({
          reply: "Lookup can ship a full demo with tests and Docker.",
          options: [
            { id: "1", label: "Full Demo with Tests & Docker", detail: "Build the lookup app, tests, and Dockerfile." },
            { id: "3", label: "Hold for now", detail: "Save the plan without starting work." },
          ],
        }),
      ),
    };
    await handleChat(ctx, "chief-of-staff", "Build a contact lookup web app with tests and Docker");
    const card = planCardFrom(store);
    await handleSelect(ctx, "chief-of-staff", { cardId: card.id, optionIds: ["3"] });
    const after = snapshot(ctx, "chief-of-staff");
    assert.equal(after.tasks.length, 0);
    assert.equal(after.messages.some((message) => message.text === "Recorded 3."), true);
  } finally {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("approve-build still starts the Engineer build", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "trio-plan-approve-"));
  const store = openTeamStore({ team: "payments", dataDir });
  try {
    const ctx = {
      team: "payments",
      store,
      targetRepos: [{ name: "shop", repo: "example/shop", defaultBranch: "main" }],
    };
    await handleChat(ctx, "chief-of-staff", "Add a receipt note on the fare");
    const card = planCardFrom(store);
    assert.equal(card.options[0]?.id, "approve-build");
    await handleSelect(ctx, "chief-of-staff", { cardId: card.id, optionIds: ["approve-build"] });
    const after = snapshot(ctx, "chief-of-staff");
    assert.equal(after.tasks.length > 0, true);
  } finally {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("HTTP /team/<team>/select starts the Engineer build for model option ids 1 and full-demo", async () => {
  const dir = mkdtempSync(join(tmpdir(), "trio-plan-http-"));
  const root = join(dir, "app");
  mkdirSync(join(root, "config/teams/payments"), { recursive: true });
  writeFileSync(
    join(root, "config/portal.yaml"),
    "links:\n  - team: payments\n    path: /team/payments\n    password_secret: secret://team-payments-password\n",
  );
  writeFileSync(
    join(root, "config/teams/payments/team.yaml"),
    "team: payments\nextra_checks: []\ntools: []\ntargetRepos:\n  - name: payments\n    repo: example/payments\n    defaultBranch: main\n",
  );
  const secrets = join(dir, "secrets");
  writeFileSync(secrets, "team-payments-password=correct-horse\n", { mode: 0o600 });

  const store = openTeamStore({ team: "payments", dataDir: dir });
  const ctx = {
    team: "payments",
    store,
    teams: ["payments"],
    targetRepos: [{ name: "payments", repo: "example/payments", defaultBranch: "main" }],
    provider: stubProvider(JSON.stringify(rankedPlan)),
  };
  await handleChat(ctx, "chief-of-staff", "Build a contact lookup web app with tests and Docker");
  const card = planCardFrom(store);
  await handleChat(ctx, "chief-of-staff", "Build a contact lookup web app with tests and Docker");
  const nextCard = optionCardSchema.parse(
    store
      .listMessages("chief-of-staff")
      .flatMap((message) => message.blocks)
      .filter((block) => block.kind === "option-card")
      .at(-1)?.payload,
  );
  store.close();
  assert.equal(card.options.some((option) => option.id === "1"), true);
  assert.equal(nextCard.options.some((option) => option.id === "full-demo"), true);

  const server = start(0, { root, secretsFile: secrets, dataDir: dir });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  const base = `http://127.0.0.1:${address.port}`;
  const headers = { authorization: "Bearer correct-horse", "content-type": "application/json" };
  try {
    const selected = await fetch(`${base}/team/payments/select`, {
      method: "POST",
      headers,
      body: JSON.stringify({ bot: "chief-of-staff", cardId: card.id, optionIds: ["1"] }),
    });
    assert.equal(selected.status, 200);
    const after = (await selected.json()) as {
      tasks: Array<{ title: string }>;
      messages: Array<{ text: string }>;
    };
    assert.equal(after.tasks.length > 0, true);
    assert.equal(after.messages.some((message) => message.text === "Recorded 1."), false);
    assert.equal(after.messages.some((message) => message.text.includes("Engineer is working")), true);

    const selectedFull = await fetch(`${base}/team/payments/select`, {
      method: "POST",
      headers,
      body: JSON.stringify({ bot: "chief-of-staff", cardId: nextCard.id, optionIds: ["full-demo"] }),
    });
    assert.equal(selectedFull.status, 200);
    const fullAfter = (await selectedFull.json()) as {
      tasks: Array<{ title: string }>;
      messages: Array<{ text: string }>;
    };
    assert.equal(fullAfter.messages.some((message) => message.text === "Recorded full-demo."), false);
    assert.equal(fullAfter.tasks.length > 1, true);
  } finally {
    server.close();
    await once(server, "close");
    rmSync(dir, { recursive: true, force: true });
  }
});
