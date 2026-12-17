import assert from "node:assert/strict";
import { test } from "node:test";

import fc from "fast-check";

import { repoRoot } from "../../gate/src/repo-root.ts";
import { answerTurn } from "../src/answer.ts";
import { loadCatalog } from "../src/catalog.ts";
import { contentAgrees, ungroundedValues } from "../src/content.ts";
import { redactReply } from "../src/measure.ts";
import { componentNames, surface } from "../src/messages.ts";
import {
  INSTRUCTION_LEAD,
  composeWithTransport,
  modelInstructions,
  propertyPhrase,
  type ModelTransport,
  type TransportRequest,
  type TransportResponse,
} from "../src/model.ts";
import { moduleRoot } from "../src/paths.ts";
import { join } from "node:path";

const catalog = loadCatalog(join(moduleRoot(), "catalog/components.yaml"));
const seed = { seed: 20261216, numRuns: 100 };
const letters = fc.array(fc.constantFrom("q", "z", "x"), { minLength: 6, maxLength: 10 }).map((chars) => chars.join(""));

function transport(reply: (request: TransportRequest, call: number) => TransportResponse | Promise<TransportResponse>): {
  client: ModelTransport;
  seen: TransportRequest[];
} {
  const seen: TransportRequest[] = [];
  const client: ModelTransport = {
    modelId: "recorded",
    provider: "bedrock",
    region: "ap-southeast-2",
    async converse(request) {
      seen.push(request);
      return reply(request, seen.length);
    },
  };
  return { client, seen };
}

function dataCall(input: Record<string, unknown> = {}): TransportResponse {
  return {
    stopReason: "tool_use",
    output: { message: { role: "assistant", content: [{ toolUse: { toolUseId: "data-1", name: "list_specs", input } }] } },
  };
}

function rows(count: number): { title: string; rows: { id: string; values: { summary: string } }[] } {
  return { title: "Features", rows: Array.from({ length: count }, (_item, index) => ({ id: `s${index}`, values: { summary: `s${index}` } })) };
}

test("shape phrases in the prompt match the catalog schema", () => {
  const prompt = modelInstructions(catalog);
  assert.equal(prompt.includes("action is an object with event.name, not a string"), false);
  fc.assert(
    fc.property(fc.constantFrom(...catalog.components), (component) => {
      const line = prompt.split("\n").find((item) => item.startsWith(`${component.id}:`)) ?? "";
      return Object.entries(component.properties).every(([key, schema]) => {
        const phrase = propertyPhrase(key, schema);
        const opposite = phrase.includes("string") ? `${key} is an object` : phrase.includes("object") ? `${key} is a string` : "";
        return line.includes(phrase) && (opposite === "" || !line.includes(opposite));
      });
    }),
    seed,
  );
});

test("chart grouping guidance comes from the catalog series field", () => {
  const chart = catalog.components.find((component) => {
    const series = component.bind.series;
    return typeof series === "object" && series !== null && !Array.isArray(series) && typeof (series as { by?: unknown }).by === "string";
  });
  assert.ok(chart !== undefined);
  const series = chart.bind.series as { by: string };
  const prompt = modelInstructions(catalog);
  assert.match(prompt, new RegExp(`one per ${series.by} group, not one label per row`));
  assert.match(chart.useWhen, /not one label per record/);
});

test("titles, stat labels, and row ids are not grounded, and invented cells are", () => {
  fc.assert(
    fc.property(letters, (noise) => {
      const titled = ungroundedValues(
        [{ title: noise, label: `Total ${noise}`, rows: [{ id: noise, cells: ["kept"] }] }],
        "show the list",
        [{ rows: [{ id: "1", values: { title: "kept" } }] }],
      );
      const invented = ungroundedValues(
        [{ rows: [{ id: "1", cells: [`zz${noise}`] }] }],
        "show the list",
        [{ rows: [{ id: "1", values: { title: "kept" } }] }],
      );
      const counted = ungroundedValues([{ label: `Total ${noise}`, value: "4" }], "how many specs", [{ rows: [{}, {}, {}, {}] }]);
      return titled.length === 0 && counted.length === 0 && invented.some((line) => line.includes(`zz${noise}`));
    }),
    seed,
  );
});

test("string data matches after case and whitespace changes, and numbers stay exact", () => {
  fc.assert(
    fc.property(fc.integer({ min: 0, max: 40 }), fc.integer({ min: 0, max: 40 }), letters, (left, right, label) => {
      const shown = surface([{ id: "root", component: "Chart", title: "Sizes", kind: "bar", labels: [` ${label.toUpperCase()} `], values: [left] }], "Sizes");
      const expected = surface([{ id: "root", component: "Chart", title: "Other", kind: "line", labels: [label], values: [right] }], "Other");
      return contentAgrees(shown, expected) === (left === right);
    }),
    seed,
  );
});

test("an extra diagram edge and a moved group item are wrong", () => {
  const base = surface(
    [{ id: "root", component: "MermaidDiagram", title: "Work", diagram: "stateDiagram-v2\n  ready --> built", states: ["ready", "built"], action: "show_state" }],
    "Work",
  );
  const extra = surface(
    [
      {
        id: "root",
        component: "MermaidDiagram",
        title: "Work",
        diagram: "stateDiagram-v2\n  ready --> built\n  escalated --> deployed",
        states: ["ready", "built"],
        action: "show_state",
      },
    ],
    "Work",
  );
  assert.equal(contentAgrees(extra, base), false);
  const grouped = (big: string, small: string) =>
    surface(
      [
        {
          id: "root",
          component: "GroupedList",
          title: "Features",
          groups: [
            { name: "Big", items: [{ id: big, label: " Alpha " }] },
            { name: "small", items: [{ id: small, label: "beta" }] },
          ],
        },
      ],
      "Features",
    );
  assert.equal(contentAgrees(grouped("a", "b"), grouped("A", "B")), true);
  assert.equal(contentAgrees(grouped("a", "b"), grouped("b", "a")), false);
  fc.assert(
    fc.property(letters, letters, (from, to) => {
      const edge = from === to ? `${from}x` : to;
      const plain = surface([{ id: "root", component: "MermaidDiagram", title: "Work", diagram: `stateDiagram-v2\n  ${from} --> ${edge}`, states: [from, edge], action: "show_state" }], "Work");
      const added = surface(
        [{ id: "root", component: "MermaidDiagram", title: "Work", diagram: `stateDiagram-v2\n  ${from} --> ${edge}\n  escalated --> deployed`, states: [from, edge], action: "show_state" }],
        "Work",
      );
      return contentAgrees(added, plain) === false;
    }),
    seed,
  );
});

test("an off-topic request is text only and does not need a data call", async () => {
  const text = catalog.components.find((component) => component.required.includes("text") && component.kind === "basic");
  assert.ok(text !== undefined);
  const root = repoRoot(import.meta.url);
  const reply = await answerTurn({
    team: "payments",
    body: { text: "tell me a joke about the weather" },
    appRoot: root,
    transitionsFile: join(root, "config/transitions.yaml"),
    fixtures: true,
    now: new Date("2026-12-16T00:00:00Z"),
    token: "",
    tokenEnv: "GITHUB_TOKEN",
    repository: "gwasan/trio",
  });
  assert.deepEqual(componentNames(reply.body.messages), [text.id]);
  await fc.assert(
    fc.asyncProperty(letters, async (noise) => {
      const answer = await answerTurn({
        team: "payments",
        body: { text: `qq ${noise} zz` },
        appRoot: root,
        transitionsFile: join(root, "config/transitions.yaml"),
        fixtures: true,
        now: new Date("2026-12-16T00:00:00Z"),
        token: "",
        tokenEnv: "GITHUB_TOKEN",
        repository: "gwasan/trio",
      });
      return componentNames(answer.body.messages).join(",") === text.id;
    }),
    seed,
  );
});

test("data calls stop at the catalog budget", async () => {
  let calls = 0;
  const prompt = { catalog, text: "how many specs are there", callTool: async () => {
    calls += 1;
    return rows(4);
  } };
  const { client, seen } = transport(() => dataCall());
  assert.equal(await composeWithTransport(client, prompt), undefined);
  assert.equal(calls, catalog.maxDataCalls);
  assert.match(JSON.stringify(seen[catalog.maxDataCalls + 1]?.messages ?? ""), /Data call budget is 3/);
});

test("a malformed tool argument is not resent and an invalid input error is instructions", async () => {
  await fc.assert(
    fc.asyncProperty(letters, async (noise) => {
      const prompt = { catalog, text: "how many specs are there", callTool: async () => rows(4) };
      const valid: TransportResponse = {
        stopReason: "tool_use",
        output: {
          message: {
            role: "assistant",
            content: [{ toolUse: { toolUseId: "ok", name: "render", input: { title: "specs", components: [{ id: "root", component: "Stat", label: "Total specs", value: "4" }] } } }],
          },
        },
      };
      const { client, seen } = transport((_request, call) => {
        if (call === 1) return dataCall({ [noise]: noise });
        if (call === 2) throw new Error("ValidationException: toolUse.input is invalid");
        if (call === 3) return dataCall();
        return valid;
      });
      const result = await composeWithTransport(client, prompt);
      const history = JSON.stringify(seen[1]?.messages ?? "");
      const after = JSON.stringify(seen[2]?.messages ?? "");
      return result !== undefined && !history.includes(noise) && !after.includes(noise) && after.includes("tool input was invalid");
    }),
    seed,
  );
});

test("rendered output that copies the instruction is rejected", async () => {
  const text = catalog.components.find((component) => component.required.includes("text") && component.kind === "basic");
  assert.ok(text !== undefined);
  await fc.assert(
    fc.asyncProperty(letters, async (noise) => {
      const prompt = { catalog, text: `qq ${noise} zz`, callTool: async () => rows(0) };
      const copied: TransportResponse = {
        stopReason: "tool_use",
        output: {
          message: {
            role: "assistant",
            content: [
              {
                toolUse: {
                  toolUseId: "bad",
                  name: "render",
                  input: { title: "Answer", components: [{ id: "root", component: text.id, text: `${INSTRUCTION_LEAD} ${noise}` }] },
                },
              },
            ],
          },
        },
      };
      const { client, seen } = transport(() => copied);
      const result = await composeWithTransport(client, prompt);
      return result === undefined && JSON.stringify(seen[1]?.messages ?? "").includes("Do not copy the instruction");
    }),
    seed,
  );
});

test("temporary keys and letter-digit secret keys are redacted", () => {
  fc.assert(
    fc.property(
      fc.array(fc.constantFrom(..."ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789".split("")), { minLength: 16, maxLength: 16 }),
      fc.tuple(
        fc.array(fc.constantFrom(..."ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("")), { minLength: 13, maxLength: 13 }),
        fc.array(fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz".split("")), { minLength: 13, maxLength: 13 }),
        fc.array(fc.constantFrom(..."0123456789".split("")), { minLength: 14, maxLength: 14 }),
      ),
      (temporary, [upper, lower, digits]) => {
        const asia = `ASIA${temporary.join("")}`;
        const secret = `${upper.join("")}${lower.join("")}${digits.join("")}`;
        const text = String(redactReply(`key ${asia} secret ${secret}`));
        return asia.length === 20 && secret.length === 40 && !text.includes(asia) && !text.includes(secret);
      },
    ),
    seed,
  );
});
