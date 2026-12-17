import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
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
import { acceptRenderInput, explainRenderInput, renderToolSchema } from "../src/schema.ts";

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
      const actions = catalog.actions.map((action) => action.name);
      return Object.entries(component.properties).every(([key, schema]) => {
        const phrase = propertyPhrase(key, schema, actions);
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
  const moved = (big: { id: string; label: string }, small: { id: string; label: string }) =>
    surface(
      [
        {
          id: "root",
          component: "GroupedList",
          title: "Features",
          groups: [
            { name: "Big", items: [big] },
            { name: "small", items: [small] },
          ],
        },
      ],
      "Features",
    );
  const alpha = { id: "a", label: "Alpha" };
  const beta = { id: "b", label: "beta" };
  assert.equal(contentAgrees(moved(alpha, beta), moved(beta, alpha)), false);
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

test("mermaid's state parser is MIT and a non-transition is rejected on its line", () => {
  const licence = JSON.parse(readFileSync(fileURLToPath(import.meta.resolve("mermaid/package.json")), "utf8")) as { license?: string };
  assert.equal(licence.license, "MIT");
  const divider = "stateDiagram-v2\n  state Active {\n    a --> b\n    --\n    c --> d\n  }";
  const divided = diagramInput(divider, ["a", "b", "c", "d"]);
  const open = diagramInput("stateDiagram-v2\n  state Active {\n    a --> b\n    c --> d\n  }", ["a", "b", "c", "d"]);
  assert.match(explainRenderInput(divided).join(" "), /components\[0\]\.diagram: line 4 is not a transition/);
  assert.equal(acceptRenderInput(divided), undefined);
  assert.equal(contentAgrees(surface(divided.components, "Work"), surface(open.components, "Work")), false);
  fc.assert(
    fc.property(letters, letters, (from, to) => {
      const target = from === to ? `${from}x` : to;
      const arrow = `stateDiagram-v2\n  ${from} --> ${target}`;
      const dash = `${arrow}\n  ${from} -- ${target}`;
      const dotted = `${arrow}\n  ${from} -.-> ${target}`;
      const upper = `stateDiagram-v2\n  ${from.toUpperCase()} --> ${target.toUpperCase()}`;
      const good = diagramInput(arrow, [from, target]);
      const bad = diagramInput(dash, [from, target]);
      const dots = diagramInput(dotted, [from, target]);
      const same = diagramInput(upper, [from.toUpperCase(), target.toUpperCase()]);
      const badLine = explainRenderInput(bad).join(" ");
      const dotLine = explainRenderInput(dots).join(" ");
      return (
        acceptRenderInput(good) !== undefined &&
        contentAgrees(surface(good.components, "Work"), surface(same.components, "Work")) === true &&
        contentAgrees(surface(bad.components, "Work"), surface(good.components, "Work")) === false &&
        acceptRenderInput(bad) === undefined &&
        acceptRenderInput(dots) === undefined &&
        badLine.includes("components[0].diagram: line 3 is not a transition") &&
        dotLine.includes("components[0].diagram: line 3 is not a transition")
      );
    }),
    seed,
  );
});

test("catalog action ids are the only actions in the tool schema and the prompt", () => {
  const names = catalog.actions.map((action) => action.name);
  const prompt = modelInstructions(catalog);
  assert.equal(prompt.includes(`action is one of ${names.join(", ")}`), true);
  assert.equal(prompt.includes(`event.name, one of ${names.join(", ")}`), true);
  const column = catalog.components.find((component) => component.required.includes("children") && component.useWhen.includes("vertically"));
  const row = catalog.components.find((component) => component.useWhen.includes("side by side"));
  const chart = catalog.components.find((component) => component.useWhen.includes("Include the title."));
  assert.ok(column !== undefined && row !== undefined && chart !== undefined);
  assert.equal(prompt.includes(column.useWhen), true);
  assert.equal(prompt.includes("Omit none of them."), true);
  assert.equal(prompt.includes("Join states with -->."), true);
  fc.assert(
    fc.property(letters, (noise) => {
      const invented = `act${noise}`;
      const enums = actionEnums(renderToolSchema());
      const table = {
        title: "Features",
        components: [{ id: "root", component: "Table", title: "Features", columns: ["summary"], rows: [{ id: "r1", cells: ["one"] }], action: invented }],
      };
      const object = {
        title: "Features",
        components: [{ id: "root", component: "Table", title: "Features", columns: ["summary"], rows: [{ id: "r1", cells: ["one"] }], action: { name: invented } }],
      };
      const event = {
        title: "Features",
        components: [
          { id: "root", component: "Table", title: "Features", columns: ["summary"], rows: [{ id: "r1", cells: ["one"] }], action: { event: { name: invented } } },
        ],
      };
      const named = explainRenderInput(table).join(" ");
      const boxed = explainRenderInput(object).join(" ");
      const nested = explainRenderInput(event).join(" ");
      return (
        enums.some((values) => values.join(",") === names.join(",")) &&
        enums.every((values) => !values.includes(invented)) &&
        acceptRenderInput(table) === undefined &&
        named.includes(`unknown action '${invented}'`) &&
        names.every((name) => named.includes(name) && boxed.includes(name) && nested.includes(name))
      );
    }),
    seed,
  );
});

test("removing the group name from the comparison hides a moved item", () => {
  const source = readFileSync(join(moduleRoot(), "src/content.ts"), "utf8");
  const template = "member:${name}:${id}:${label}";
  assert.equal(source.includes(template), true);
  const grouped = (big: { id: string; label: string }, small: { id: string; label: string }) =>
    surface(
      [
        {
          id: "root",
          component: "GroupedList",
          title: "Features",
          groups: [
            { name: "Big", items: [big] },
            { name: "small", items: [small] },
          ],
        },
      ],
      "Features",
    );
  const alpha = { id: "a", label: "alpha" };
  const beta = { id: "b", label: "beta" };
  const placed = (templateText: string, big: { id: string; label: string }, small: { id: string; label: string }) =>
    [fillMember(templateText, "big", big), fillMember(templateText, "small", small)].sort().join("|");
  assert.equal(contentAgrees(grouped(alpha, beta), grouped(beta, alpha)), false);
  const dropped = template.replace("${name}:", "");
  assert.notEqual(dropped, template);
  assert.equal(placed(template, alpha, beta) === placed(template, beta, alpha), false);
  assert.equal(placed(dropped, alpha, beta) === placed(dropped, beta, alpha), true);
});

test("invalid tool input drops the failed exchange, and leaving it in keeps the tool result", async () => {
  const source = readFileSync(join(moduleRoot(), "src/model.ts"), "utf8");
  const call = "if (invalidInput) stripLastToolExchange(messages);";
  assert.equal(source.includes(call), true);
  assert.equal(source.replace(call, "").includes(call), false);
  await fc.assert(
    fc.asyncProperty(letters, async (noise) => {
      const marker = `qq${noise}`;
      const prompt = { catalog, text: "how many specs are there", callTool: async () => ({ marker, ...rows(1) }) };
      const valid: TransportResponse = {
        stopReason: "tool_use",
        output: {
          message: {
            role: "assistant",
            content: [{ toolUse: { toolUseId: "ok", name: "render", input: { title: "specs", components: [{ id: "root", component: "Stat", label: "Total specs", value: "1" }] } } }],
          },
        },
      };
      const { client, seen } = transport((_request, callNumber) => {
        if (callNumber === 1) return dataCall();
        if (callNumber === 2) throw new Error("ValidationException: toolUse.input is invalid");
        return valid;
      });
      const result = await composeWithTransport(client, prompt);
      const sent = JSON.stringify(seen[1]?.messages ?? "");
      const after = JSON.stringify(seen[2]?.messages ?? "");
      return result !== undefined && sent.includes(marker) && !after.includes(marker) && after.includes("tool input was invalid");
    }),
    seed,
  );
});

function diagramInput(diagram: string, states: string[]): { title: string; components: Record<string, unknown>[] } {
  return {
    title: "Work",
    components: [{ id: "root", component: "MermaidDiagram", title: "Work", diagram, states, action: "show_state" }],
  };
}

function actionEnums(schema: unknown): string[][] {
  const found: string[][] = [];
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (typeof value !== "object" || value === null) return;
    const record = value as { enum?: unknown };
    if (Array.isArray(record.enum) && record.enum.every((item) => typeof item === "string")) found.push(record.enum);
    for (const child of Object.values(record)) visit(child);
  };
  visit(schema);
  return found;
}

function fillMember(template: string, name: string, item: { id: string; label: string }): string {
  return template.replaceAll("${name}", name).replaceAll("${id}", item.id).replaceAll("${label}", item.label);
}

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
