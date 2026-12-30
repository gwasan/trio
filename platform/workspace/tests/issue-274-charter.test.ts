import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { ensureCharterPlaceholders } from "../src/charter.ts";
import { handleChat, handleSelect } from "../src/engine.ts";
import { openTeamStore } from "../../team-store/src/index.ts";
import { openWorkspaceMemory } from "../../team-store/src/workspace-memory.ts";
import type { OptionCard } from "../src/schema.ts";

function lastCard(store: ReturnType<typeof openTeamStore>): OptionCard {
  const messages = store.listMessages("chief-of-staff");
  for (const message of messages.slice().reverse()) {
    for (const block of message.blocks) {
      if (block.kind === "option-card") return block.payload as OptionCard;
    }
  }
  throw new Error("no option card");
}

test("#274 a clear feature request asks at most one setup question before the plan", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "trio-274-charter-"));
  const store = openTeamStore({ team: "team-a", dataDir });
  const memory = openWorkspaceMemory({ dataDir });
  try {
    ensureCharterPlaceholders(memory, "team-a");
    const ctx = {
      team: "team-a",
      store,
      dataDir,
      memory,
      teams: ["team-a"],
      targetRepos: [{ name: "web", repo: "example/web", defaultBranch: "main" }],
    };
    const human =
      "Build a clean homepage with a prominent search form, clickable example contacts, clear verdicts, and navigation links.";
    await handleChat(ctx, "chief-of-staff", human);
    const asked = lastCard(store);
    assert.equal(asked.purpose, "charter");
    await handleChat(ctx, "chief-of-staff", "Northwind Catalog");
    const next = lastCard(store);
    assert.equal(next.purpose, "plan");
    const charterQuestions = store
      .listMessages("chief-of-staff")
      .flatMap((message) => message.blocks)
      .filter((block) => block.kind === "option-card" && (block.payload as OptionCard).purpose === "charter");
    assert.equal(charterQuestions.length <= 2, true);
    assert.equal(charterQuestions.length, 1);
  } finally {
    memory.close();
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("#274 skipping the setup question on a clear feature request goes straight to the plan", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "trio-274-skip-"));
  const store = openTeamStore({ team: "team-a", dataDir });
  const memory = openWorkspaceMemory({ dataDir });
  try {
    ensureCharterPlaceholders(memory, "team-a");
    const ctx = {
      team: "team-a",
      store,
      dataDir,
      memory,
      teams: ["team-a"],
      targetRepos: [{ name: "web", repo: "example/web", defaultBranch: "main" }],
    };
    await handleChat(ctx, "chief-of-staff", "Build a homepage with a search form and clear verdicts.");
    const asked = lastCard(store);
    assert.equal(asked.purpose, "charter");
    await handleSelect(ctx, "chief-of-staff", { cardId: asked.id, optionIds: ["skip-slot"] });
    assert.equal(lastCard(store).purpose, "plan");
  } finally {
    memory.close();
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
