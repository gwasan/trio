import assert from "node:assert/strict";
import { test } from "node:test";

import fc from "fast-check";

import { repoRoot } from "../../gate/src/repo-root.ts";
import { answerTurn } from "../src/answer.ts";
import { loadCatalog } from "../src/catalog.ts";
import { replyCountedCorrect } from "../src/measure.ts";
import { surface } from "../src/messages.ts";
import { catalogFile } from "../src/paths.ts";
import { acceptForRender } from "../src/schema-core.ts";
import { acceptRenderInput, buildSchema, catalogSchema, explainRenderInput, renderToolSchema, validateCatalog } from "../src/schema.ts";
import { GRAPHICAL_FAILURE } from "../src/telemetry.ts";

const catalog = loadCatalog(catalogFile());

test("the runtime schema is built from the catalog entries", () => {
  assert.deepEqual(catalogSchema(), buildSchema(catalog));
  const names = componentConsts(catalogSchema());
  assert.deepEqual(names.sort(), catalog.components.map((component) => component.id).sort());
});

test("a catalog table is accepted and a hostile copy is not rendered", () => {
  const messages = surface(
    [
      {
        id: "root",
        component: "Table",
        title: "Merged pull requests",
        columns: ["number", "title"],
        rows: [{ id: "18", cells: ["18", "Record the fare"] }],
        action: "open_row",
      },
    ],
    "Merged pull requests",
  );
  let rendered = 0;
  assert.equal(validateCatalog(messages), true);
  assert.equal(
    acceptForRender(catalogSchema(), messages, () => {
      rendered += 1;
    }),
    true,
  );
  assert.equal(rendered, 1);
  const hostile = structuredClone(messages) as { updateComponents: { components: { title: string }[] } }[];
  const component = hostile[1]?.updateComponents.components[0];
  assert.ok(component !== undefined);
  component.title = "<script>";
  rendered = 0;
  assert.equal(validateCatalog(hostile), false);
  assert.equal(
    acceptForRender(catalogSchema(), hostile, () => {
      rendered += 1;
    }),
    false,
  );
  assert.equal(rendered, 0);
});

test("the render tool schema is generated from every catalog component", () => {
  const blob = JSON.stringify(renderToolSchema());
  for (const component of catalog.components) assert.equal(blob.includes(`"${component.id}"`), true, component.id);
  const stat = acceptRenderInput({
    title: "specs",
    components: [{ id: "root", component: "Stat", label: "specs", value: "4" }],
  });
  assert.equal(validateCatalog(stat), true);
  assert.equal(acceptRenderInput({ title: "specs", components: [{ id: "root", component: "Stat", label: "<script>", value: "4" }] }), undefined);
  const extra = { title: "specs", components: [{ id: "root", component: "Stat", label: "specs", value: "4" }], extra: "x" };
  assert.equal(acceptRenderInput(extra), undefined);
  assert.match(explainRenderInput(extra).join("; "), /extra: unknown field 'extra'/);
  assert.equal(acceptRenderInput({ messages: ["not", "a", "surface"] }), undefined);
});

test("any model output that fails the schema never renders and is counted as a failure", async () => {
  const schema = catalogSchema();
  const root = repoRoot(import.meta.url);
  await fc.assert(
    fc.asyncProperty(fc.jsonValue(), async (value) => {
      if (validateCatalog(value)) return true;
      const seen = { rendered: false };
      acceptForRender(schema, value, () => {
        seen.rendered = true;
      });
      const reply = await answerTurn({
        team: "payments",
        body: { text: "how many specs are there" },
        appRoot: root,
        transitionsFile: `${root}/config/transitions.yaml`,
        fixtures: true,
        now: new Date("2026-12-16T00:00:00Z"),
        token: "",
        tokenEnv: "GITHUB_TOKEN",
        repository: "gwasan/trio",
        model: { async compose() { return value; } },
      });
      return (
        seen.rendered === false &&
        reply.body.failed === true &&
        reply.body.error === GRAPHICAL_FAILURE &&
        !Array.isArray(reply.body.messages) &&
        replyCountedCorrect(["Stat"], reply.body) === false
      );
    }),
    { seed: 20261216, numRuns: 100 },
  );
});

test("agent output that fails the catalog schema is rejected and never rendered", () => {
  const schema = catalogSchema();
  fc.assert(
    fc.property(fc.jsonValue(), (value) => {
      const seen = { rendered: false };
      const accepted = acceptForRender(schema, value, () => {
        seen.rendered = true;
      });
      const valid = validateCatalog(value);
      return accepted === valid && seen.rendered === valid;
    }),
    { seed: 20261216, numRuns: 100 },
  );
});

function componentConsts(schema: object): string[] {
  const found: string[] = [];
  walk(schema, found);
  return found;
}

function walk(node: unknown, found: string[]): void {
  if (typeof node !== "object" || node === null) return;
  if (Array.isArray(node)) {
    for (const item of node) walk(item, found);
    return;
  }
  const record = node as Record<string, unknown>;
  const properties = record.properties;
  if (typeof properties === "object" && properties !== null && !Array.isArray(properties)) {
    const marker = (properties as Record<string, unknown>).component;
    if (typeof marker === "object" && marker !== null && typeof (marker as { const?: unknown }).const === "string") {
      found.push((marker as { const: string }).const);
    }
  }
  for (const value of Object.values(record)) walk(value, found);
}
