import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  CHARTER_SLOTS,
  charterMemoryHints,
  ensureCharterPlaceholders,
  normalizeProductName,
  parseCharterUpdate,
  readCharterSnapshot,
  writeCharterSlot,
  writeCharterSnapshot,
} from "../src/charter.ts";
import { handleChat } from "../src/engine.ts";
import { productCharterProblems } from "../src/product-gate.ts";
import { openTeamStore } from "../../team-store/src/index.ts";
import { openWorkspaceMemory } from "../../team-store/src/workspace-memory.ts";

const productNameSlot = CHARTER_SLOTS.find((slot) => slot.nodeKey === "charter:product-name");
if (productNameSlot === undefined) throw new Error("missing product name slot");

test("#275 resolved product names drop trailing sentence punctuation and surrounding quotes", () => {
  assert.equal(normalizeProductName("Acme."), "Acme");
  assert.equal(normalizeProductName("Acme!"), "Acme");
  assert.equal(normalizeProductName("Northwind, "), "Northwind");
  assert.equal(normalizeProductName('"SignalCheck".'), "SignalCheck");
  assert.equal(normalizeProductName("Acme?!"), "Acme");
  assert.equal(normalizeProductName("Node.js"), "Node.js");
  assert.equal(parseCharterUpdate("The product name is Acme.")?.content, "Acme");
  assert.equal(parseCharterUpdate("Actually our product name is Northwind, ")?.content, "Northwind");
  assert.equal(parseCharterUpdate("Set the product name to SignalCheck!")?.content, "SignalCheck");
  assert.equal(parseCharterUpdate("Our mission is to help people.")?.content, "to help people.");
});

test("#275 answering the product name question stores the name without its trailing full stop", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "trio-275-name-"));
  const store = openTeamStore({ team: "acme", dataDir });
  const memory = openWorkspaceMemory({ dataDir });
  try {
    ensureCharterPlaceholders(memory, "acme");
    const ctx = {
      team: "acme",
      store,
      dataDir,
      memory,
      teams: ["acme"],
      targetRepos: [{ name: "web", repo: "example/web", defaultBranch: "main" }],
    };
    await handleChat(ctx, "chief-of-staff", "Build a homepage with a search form and clear verdicts.");
    await handleChat(ctx, "chief-of-staff", "The product name is Acme.");
    const hints = charterMemoryHints(memory);
    const name = hints.find((hint) => hint.title === "Product name")?.content;
    assert.equal(name, "Acme");
  } finally {
    memory.close();
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("#275 the product gate expects the normalized product name from an older snapshot", () => {
  const root = mkdtempSync(join(tmpdir(), "trio-275-gate-"));
  const dataDir = mkdtempSync(join(tmpdir(), "trio-275-gate-memory-"));
  const memory = openWorkspaceMemory({ dataDir });
  try {
    writeCharterSlot(memory, { team: "acme", slot: productNameSlot, content: "Northwind.", sourceRef: "chat:acme" });
    const stored = memory.listNodes({ status: "active", query: "charter:product-name", pageSize: 20 }).items.find((node) => node.nodeKey === "charter:product-name");
    assert.equal(stored?.content, "Northwind");
    writeFileSync(
      join(root, "index.html"),
      "<!doctype html><html><head><title>Northwind</title></head><body><h1>Northwind</h1></body></html>",
    );
    writeCharterSnapshot(root, [{ type: "ProductCharter", title: "Product name", content: "Northwind." }]);
    const snapshot = JSON.parse(readFileSync(join(root, ".trio/charter.json"), "utf8")) as { slots: { content: string }[] };
    assert.equal(snapshot.slots[0]?.content, "Northwind");
    writeFileSync(
      join(root, ".trio/charter.json"),
      JSON.stringify({ slots: [{ type: "ProductCharter", title: "Product name", content: "Northwind." }] }),
    );
    assert.equal(readCharterSnapshot(root)[0]?.content, "Northwind");
    assert.deepEqual(productCharterProblems(root), []);
  } finally {
    memory.close();
    rmSync(root, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  }
});
