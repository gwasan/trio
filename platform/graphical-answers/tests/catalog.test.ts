import assert from "node:assert/strict";
import { test } from "node:test";

import { loadCatalog, matchAction, matchPhrase } from "../src/catalog.ts";
import { featureSize } from "../src/features.ts";
import { catalogFile } from "../src/paths.ts";

const catalog = loadCatalog(catalogFile());

test("catalog phrases map to one component each", () => {
  const expected = [
    ["show me a list of pull requests merged", "Table"],
    ["show me a list of big and small features", "GroupedList"],
    ["give me a state machine of last week's work", "MermaidDiagram"],
    ["show me a chart of feature sizes", "Chart"],
  ] as const;
  for (const [text, component] of expected) {
    assert.equal(matchPhrase(catalog, `  ${text.toUpperCase()}  `)?.component, component);
  }
  assert.equal(matchPhrase(catalog, "show me something else"), undefined);
  assert.equal(matchAction(catalog, "show_state")?.component, "Table");
  assert.equal(matchAction(catalog, "show_row")?.component, "Table");
  assert.equal(matchAction(catalog, "show_pull")?.component, "Table");
  assert.equal(matchAction(catalog, "run_code"), undefined);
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
