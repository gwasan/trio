import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { repoRoot } from "../../gate/src/repo-root.ts";
import { answerTurn } from "../src/answer.ts";
import { cueScore } from "../src/compose.ts";
import { loadCatalog } from "../src/catalog.ts";
import { componentNames } from "../src/messages.ts";
import { validateCatalog } from "../src/schema.ts";
import { featureSize } from "../src/features.ts";
import { loadEval } from "../src/measure.ts";
import { catalogFile, evalFile, moduleRoot } from "../src/paths.ts";

const catalog = loadCatalog(catalogFile());

test("catalog cues score a component without a per-request branch", () => {
  assert.ok(cueScore(["list", "table"], "show me a list of pull requests merged") > 0);
  assert.ok(cueScore(["big and small", "big", "small"], "show me a list of big and small features") > cueScore(["list"], "show me a list of big and small features"));
  assert.equal(cueScore(["list", "table", "rows"], "tell me a joke about the weather"), 0);
  assert.equal(catalog.components.filter((component) => component.kind === "trio").length >= 5, true);
  assert.equal(catalog.tools.length >= 4, true);
});

test("size uses the field when present and the check threshold when it is absent", () => {
  assert.equal(featureSize("big", 1, catalog.size), "big");
  assert.equal(featureSize("small", 9, catalog.size), "small");
  assert.equal(featureSize(undefined, 3, catalog.size), "big");
  assert.equal(featureSize(undefined, 2, catalog.size), "small");
  assert.equal(featureSize("medium", 4, catalog.size), undefined);
  assert.equal(catalog.size.threshold, 3);
  assert.equal(catalog.windowDays, 7);
});

test("a trio component is a catalog entry plus a renderer, not an agent edit", () => {
  const root = moduleRoot();
  const sources = [
    "src/answer.ts",
    "src/compose.ts",
    "src/bind.ts",
    "src/schema.ts",
    "src/model.ts",
    "src/content.ts",
    "src/provider.ts",
    "src/telemetry.ts",
    "src/tools.ts",
    "../portal/src/server.ts",
    "../portal/src/page.ts",
  ].map((file) => readFileSync(join(root, file), "utf8"));
  const trio = catalog.components.filter((component) => component.kind === "trio");
  assert.ok(trio.some((component) => component.id === "Stat"));
  assert.ok(catalog.components.some((component) => component.id === "Text"));
  assert.ok(catalog.components.length > trio.length);
  for (const component of catalog.components) {
    for (const source of sources) assert.equal(namesComponent(source, component.id), false, component.id);
  }
  for (const component of trio) {
    assert.equal(existsSync(join(root, "src/renderers", `${component.id}.ts`)), true);
  }
  const renderers = readdirSync(join(root, "src/renderers")).filter((name) => name.endsWith(".ts") && name !== "load.ts");
  assert.deepEqual(renderers.map((name) => name.slice(0, -3)).sort(), trio.map((component) => component.id).sort());
});

test("every component says when to use it", () => {
  for (const component of catalog.components) assert.equal(component.useWhen.length > 0, true, component.id);
});

test("grouped feature requests bind a component that exists", async () => {
  const grouping = catalog.components.find((component) => component.cues.includes("big and small"));
  assert.ok(grouping !== undefined);
  assert.equal(catalog.components.some((component) => component.id === grouping.id), true);
  const root = repoRoot(import.meta.url);
  for (const text of ["show me a list of big and small features", "group features into big and small"]) {
    const reply = await answerTurn({
      team: "payments",
      body: { text },
      appRoot: root,
      transitionsFile: join(root, "config/transitions.yaml"),
      fixtures: true,
      now: new Date("2026-12-16T00:00:00Z"),
      token: "",
      tokenEnv: "GITHUB_TOKEN",
      repository: "gwasan/trio",
    });
    assert.equal(validateCatalog(reply.body.messages), true, text);
    assert.deepEqual(componentNames(reply.body.messages), [grouping.id], text);
  }
});

test("holdout phrasings are not written into the catalog or the agent", () => {
  const evaluation = loadEval(evalFile());
  const holdouts = evaluation.requests.filter((request) => request.holdout);
  assert.ok(holdouts.length >= 5);
  assert.ok(evaluation.requests.length >= 20);
  const root = moduleRoot();
  const blob = [
    readFileSync(catalogFile(), "utf8"),
    ...readdirSync(join(root, "src"))
      .filter((name) => name.endsWith(".ts"))
      .map((name) => readFileSync(join(root, "src", name), "utf8")),
  ].join("\n");
  for (const request of holdouts) assert.equal(blob.includes(request.text), false, request.id);
});

function namesComponent(source: string, id: string): boolean {
  return new RegExp(`(^|[^A-Za-z0-9])${id}([^A-Za-z0-9]|$)`).test(source);
}
