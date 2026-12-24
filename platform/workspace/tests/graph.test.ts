import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { buildFlowGraph } from "../src/graph.ts";
import { flowGraphSchema } from "../src/schema.ts";

test("the customer-first graph starts at Customer and follows real folders", () => {
  const root = mkdtempSync(join(tmpdir(), "trio-graph-"));
  try {
    mkdirSync(join(root, "web"));
    mkdirSync(join(root, "api"));
    mkdirSync(join(root, "store"));
    writeFileSync(join(root, "web", "index.ts"), "export {}\n");
    const graph = buildFlowGraph({
      team: "catalog",
      targetRepos: [{ name: "shop", repo: "example/shop", defaultBranch: "main", deployUrl: "https://shop.example" }],
      targetRoot: root,
      changedPaths: ["web"],
      handoffs: [
        {
          id: "h1",
          issueUrl: "local://handoff/catalog/orders/1",
          sourceTeam: "catalog",
          targetTeam: "orders",
          status: "open",
          summary: "Need the order id contract",
          createdAt: "2026-12-23T00:00:00.000Z",
        },
      ],
    });
    const parsed = flowGraphSchema.parse(graph);
    assert.equal(parsed.nodes[0]?.id, "customer");
    assert.equal(parsed.nodes[0]?.column, 0);
    assert.equal(parsed.nodes.some((node) => node.path === "shop" && node.column === 1 && node.title === "shop"), true);
    assert.equal(parsed.nodes.some((node) => node.path === "web" && node.changed), true);
    assert.equal(parsed.nodes.some((node) => node.type === "handoff" && node.owner === "orders"), true);
    assert.equal(parsed.edges.some((edge) => edge.from === "customer"), true);
    assert.equal(parsed.nodes.some((node) => node.type === "agent" && node.owner === "catalog"), true);
    assert.equal(parsed.nodes.filter((node) => node.column === 1).every((node) => node.path === "shop"), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the product group node stays the target repository name when public/ exists", () => {
  const root = mkdtempSync(join(tmpdir(), "trio-graph-public-"));
  try {
    mkdirSync(join(root, "public"));
    writeFileSync(join(root, "public", "index.html"), "<!doctype html><title>lookup</title>\n");
    const graph = buildFlowGraph({
      team: "lookup",
      targetRepos: [{ name: "trio-demo-truecontact", repo: "example/trio-demo-truecontact", defaultBranch: "main" }],
      targetRoot: root,
      changedPaths: ["public/index.html"],
    });
    const parsed = flowGraphSchema.parse(graph);
    const product = parsed.nodes.find((node) => node.column === 1);
    assert.equal(product?.title, "trio-demo-truecontact");
    assert.equal(product?.path, "trio-demo-truecontact");
    assert.equal(parsed.nodes.some((node) => node.column === 1 && node.title === "public"), false);
    assert.equal(parsed.nodes.some((node) => node.path === "public" && node.title === "public"), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
