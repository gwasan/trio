import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import fc from "fast-check";

import { loadCatalog } from "../src/catalog.ts";
import { catalogFile } from "../src/paths.ts";
import { normaliseRegistryRequest, normaliseRenderInput, normaliseToolName, spikeSetupNeeded } from "../src/provider.ts";
import type { TransportRequest } from "../src/model.ts";
import { acceptRenderInput } from "../src/schema.ts";

const catalog = loadCatalog(catalogFile());
const ids = catalog.components.map((component) => component.id);
const reserved = new Set(["id", "component", "type", "props"]);
for (const component of catalog.components) {
  for (const key of Object.keys(component.properties)) reserved.add(key);
}

test("type is renamed to component and an unknown field is still rejected", () => {
  const extra = fc.string({ minLength: 1, maxLength: 12 }).filter((value) => /^[a-z][a-z0-9]*$/.test(value) && !reserved.has(value));
  fc.assert(
    fc.property(fc.constantFrom(...ids), extra, (id, field) => {
      const once = normaliseRenderInput({ title: "Answer", components: [{ id: "root", type: id, [field]: "x" }] });
      const twice = normaliseRenderInput(once);
      const component = arrayRecord(once.components, 0);
      return (
        component?.component === id &&
        !("type" in component) &&
        component[field] === "x" &&
        JSON.stringify(once) === JSON.stringify(twice) &&
        acceptRenderInput(once) === undefined
      );
    }),
    { seed: 20261216, numRuns: 100 },
  );
});

test("nested props are lifted and an unknown field is still rejected", () => {
  fc.assert(
    fc.property(fc.constantFrom(...ids), (id) => {
      const once = normaliseRenderInput({
        title: "Answer",
        components: [{ id: "root", component: id, props: { notAField: "x" } }],
      });
      const component = arrayRecord(once.components, 0);
      return component?.notAField === "x" && !("props" in component) && acceptRenderInput(once) === undefined;
    }),
    { seed: 20261216, numRuns: 100 },
  );
});

test("a components string is parsed and an unknown component is still rejected", () => {
  const unknown = fc.string({ minLength: 1, maxLength: 16 }).filter((value) => /^[A-Z][A-Za-z0-9]*$/.test(value) && !ids.includes(value));
  fc.assert(
    fc.property(unknown, (id) => {
      const components = JSON.stringify([{ id: "root", type: id, props: { notAField: "x" } }]);
      const once = normaliseRenderInput({ title: "Answer", components });
      const twice = normaliseRenderInput(once);
      const component = arrayRecord(once.components, 0);
      return (
        Array.isArray(once.components) &&
        component?.component === id &&
        component.notAField === "x" &&
        !("type" in component) &&
        !("props" in component) &&
        JSON.stringify(once) === JSON.stringify(twice) &&
        acceptRenderInput(once) === undefined
      );
    }),
    { seed: 20261216, numRuns: 100 },
  );
});

test("a channel suffix is stripped from a tool name and the prefix is kept", () => {
  const token = fc.string({ minLength: 1, maxLength: 16 }).filter((value) => /^[a-z][a-z0-9_]*$/.test(value));
  fc.assert(
    fc.property(token, token, (name, channel) => {
      return normaliseToolName(`${name}<|${channel}|>json`) === name && normaliseToolName(name) === name;
    }),
    { seed: 20261216, numRuns: 100 },
  );
  assert.equal(normaliseToolName("render<|channel|>json"), "render");
  assert.equal(normaliseToolName("other<|channel|>json"), "other");
});

test("a fresh spike checkout needs install and a newer source needs a rebuild", () => {
  const root = mkdtempSync(join(tmpdir(), "trio-spike-"));
  const empty = spikeSetupNeeded(root);
  assert.equal(empty.install, true);
  assert.equal(empty.build, true);
  const tsc = join(root, "node_modules", "typescript", "bin");
  mkdirSync(tsc, { recursive: true });
  writeFileSync(join(tsc, "tsc"), "");
  mkdirSync(join(root, "node_modules", "@aws-sdk", "client-bedrock-runtime"), { recursive: true });
  writeFileSync(join(root, "node_modules", "@aws-sdk", "client-bedrock-runtime", "package.json"), "{}");
  mkdirSync(join(root, "src", "model"), { recursive: true });
  writeFileSync(join(root, "src", "model", "registry.ts"), "export {}");
  writeFileSync(join(root, "tsconfig.json"), "{}");
  const dist = join(root, "dist", "src", "model");
  mkdirSync(dist, { recursive: true });
  const built = join(dist, "registry.js");
  writeFileSync(built, "");
  const future = new Date(Date.now() + 60_000);
  utimesSync(built, future, future);
  const ready = spikeSetupNeeded(root);
  assert.equal(ready.install, false);
  assert.equal(ready.build, false);
  const past = new Date(Date.now() - 60_000);
  utimesSync(built, past, past);
  const stale = spikeSetupNeeded(root);
  assert.equal(stale.install, false);
  assert.equal(stale.build, true);
});

test("the registry boundary drops data-tool arguments and rejects a render input that is not an object", () => {
  const noise = fc.string({ minLength: 1, maxLength: 12 }).filter((value) => /^[a-z][a-z0-9]*$/.test(value));
  fc.assert(
    fc.property(noise, (key) => {
      const request = registryRequest([{ toolUse: { toolUseId: "data-1", name: "list_specs", input: { [key]: key } } }]);
      const sent = normaliseRegistryRequest(request);
      const block = sent.messages[0]?.content[0];
      return block !== undefined && "toolUse" in block && JSON.stringify(block.toolUse.input) === "{}";
    }),
    { seed: 20261216, numRuns: 100 },
  );
  assert.throws(() => normaliseRegistryRequest(registryRequest([{ toolUse: { toolUseId: "render-1", name: "render", input: "not-json" } }])), /toolUse\.input is invalid/);
});

function registryRequest(content: TransportRequest["messages"][number]["content"]): TransportRequest {
  return {
    modelId: "recorded",
    provider: "bedrock",
    region: "ap-southeast-2",
    system: "",
    messages: [{ role: "assistant", content }],
    tools: [],
    maxTokens: 100,
  };
}

function arrayRecord(value: unknown, index: number): Record<string, unknown> | undefined {
  if (!Array.isArray(value)) return undefined;
  const item = value[index];
  if (typeof item !== "object" || item === null || Array.isArray(item)) return undefined;
  return item as Record<string, unknown>;
}
