import { Ajv2020, type ErrorObject } from "ajv/dist/2020.js";

import { loadCatalog, type CatalogComponent, type ComponentCatalog } from "./catalog.ts";
import { surface } from "./messages.ts";
import { catalogFile } from "./paths.ts";
import { containsHostile, schemaAccepts } from "./schema-core.ts";
import { parseStateDiagram } from "./state-diagram.ts";

let document: object | undefined;
let renderDocument: Record<string, unknown> | undefined;

export function catalogSchema(): object {
  if (document !== undefined) return document;
  document = buildSchema(loadCatalog(catalogFile()));
  return document;
}

export function validateCatalog(value: unknown): boolean {
  return !containsHostile(value) && schemaAccepts(catalogSchema(), value);
}

/**
 * Tool input for the one render call. Built from the catalog entries.
 * Keywords stay in the subset Bedrock tool schemas accept. The server still
 * checks the full catalog schema before anything can render.
 */
export function renderToolSchema(): Record<string, unknown> {
  if (renderDocument !== undefined) return renderDocument;
  const catalog = loadCatalog(catalogFile());
  renderDocument = {
    type: "object",
    additionalProperties: false,
    required: ["title", "components"],
    properties: {
      title: { type: "string", minLength: 1, maxLength: 400 },
      components: {
        type: "array",
        minItems: 1,
        maxItems: 8,
        items: { anyOf: catalog.components.map((component) => bedrockComponent(component)) },
      },
    },
  };
  return renderDocument;
}

const safeName = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Accept a render-tool object only when the wrapped catalog messages validate. */
export function acceptRenderInput(input: Record<string, unknown>): unknown[] | undefined {
  if (containsHostile(input) || unknownTopLevel(input).length > 0) return undefined;
  if (Array.isArray(input.messages) && validateCatalog(input.messages)) {
    const components = componentsFromMessages(input.messages);
    if (actionProblems(components).length === 0 && diagramProblems(components).length === 0) return input.messages;
  }
  if (!Array.isArray(input.components) || typeof input.title !== "string") return undefined;
  const components = input.components.filter((item): item is Record<string, unknown> => isRecord(item));
  if (components.length !== input.components.length) return undefined;
  if (actionProblems(components).length > 0 || diagramProblems(components).length > 0) return undefined;
  const messages = surface(components, input.title);
  return validateCatalog(messages) ? messages : undefined;
}

/**
 * Path and problem for one rejected render call. The caller shows this to the
 * model. Values that are not catalog ids are not quoted.
 */
export function explainRenderInput(input: Record<string, unknown>): string[] {
  if (containsHostile(input)) return ["render: contains markup that cannot be shown"];
  const problems = [...unknownTopLevel(input)];
  if (typeof input.components === "string") problems.push("components: expected an array, found a string");
  else if (!Array.isArray(input.components)) problems.push("components: expected an array");
  if (typeof input.title !== "string" || input.title.trim() === "" || input.title.length > 400) problems.push("title: expected text");
  if (Array.isArray(input.components)) {
    problems.push(...rootProblems(input.components));
    problems.push(...actionProblems(input.components));
    problems.push(...diagramProblems(input.components));
    problems.push(...componentProblems(input.components));
  }
  const unique = [...new Set(problems)].slice(0, 6);
  return unique.length > 0 ? unique : ["render: props are not valid for this component"];
}

function unknownTopLevel(input: Record<string, unknown>): string[] {
  const problems: string[] = [];
  for (const key of Object.keys(input)) {
    if (key === "title" || key === "components" || key === "messages") continue;
    problems.push(safeName.test(key) ? `${key}: unknown field '${key}'` : "render: unknown field");
  }
  return problems;
}

function componentProblems(components: readonly unknown[]): string[] {
  const catalog = loadCatalog(catalogFile());
  const problems: string[] = [];
  components.forEach((item, index) => {
    const path = `components[${index}]`;
    if (!isRecord(item)) {
      problems.push(`${path}: expected an object`);
      return;
    }
    if (typeof item.component !== "string") {
      problems.push(typeof item.type === "string" ? `${path}: missing 'component'; found 'type'` : `${path}: missing 'component'`);
      return;
    }
    const entry = catalog.components.find((component) => component.id === item.component);
    if (entry === undefined) {
      const allowed = catalog.components.map((component) => component.id).join(", ");
      problems.push(
        safeName.test(item.component)
          ? `${path}.component: unknown component '${item.component}'; allowed: ${allowed}`
          : `${path}.component: unknown component`,
      );
      return;
    }
    problems.push(...componentErrors(entry, item, path));
  });
  return problems;
}

function componentErrors(entry: CatalogComponent, item: Record<string, unknown>, path: string): string[] {
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  const check = ajv.compile(bedrockComponent(entry));
  if (check(item) === true) return [];
  const lines = (check.errors ?? []).map((error) => formatError(error, path)).filter((line) => line !== "");
  const example = lines.length > 0 ? exampleFor(entry) : undefined;
  if (example !== undefined) lines.push(`${path}: shape ${JSON.stringify(example)}`);
  return lines.length > 0 ? lines : [`${path}: props are not valid for this component`];
}

function rootProblems(components: readonly unknown[]): string[] {
  const roots = components.filter((item) => isRecord(item) && item.id === "root").length;
  return roots === 1 ? [] : ["components: one component must have id 'root'"];
}

export function exampleFor(component: CatalogComponent): Record<string, unknown> | undefined {
  const props: Record<string, unknown> = { id: "root", component: component.id };
  for (const key of component.required) props[key] = exampleValue(component.properties[key], 0);
  return acceptRenderInput({ title: "Answer", components: [props] }) === undefined ? undefined : props;
}

function exampleValue(schema: unknown, depth: number): unknown {
  if (depth > 6 || !isRecord(schema)) return "value";
  if (schema.$ref === "#/$defs/id") return loadCatalog(catalogFile()).actions[0]?.name ?? "item";
  if (Array.isArray(schema.enum)) {
    const first = schema.enum.find((item) => typeof item === "string");
    return typeof first === "string" ? first : "value";
  }
  if (schema.type === "number" || schema.type === "integer") return 1;
  if (schema.type === "array") return [exampleValue(schema.items, depth + 1)];
  if (schema.type === "object" && isRecord(schema.properties) && Array.isArray(schema.required)) {
    const object: Record<string, unknown> = {};
    for (const key of schema.required) {
      if (typeof key === "string") object[key] = exampleValue(schema.properties[key], depth + 1);
    }
    return object;
  }
  return "value";
}

function formatError(error: ErrorObject, path: string): string {
  const where = joinPointer(path, error.instancePath);
  const params = error.params;
  if (error.keyword === "required" && typeof params.missingProperty === "string") return `${where}: missing '${params.missingProperty}'`;
  if (error.keyword === "additionalProperties" && typeof params.additionalProperty === "string") {
    const field = params.additionalProperty;
    return safeName.test(field) ? `${where}.${field}: unknown field '${field}'` : `${where}: unknown field`;
  }
  if (error.keyword === "type") {
    const type = Array.isArray(params.type) ? params.type.join(" or ") : params.type;
    return `${where}: expected ${typeof type === "string" && type !== "" ? type : "value"}`;
  }
  if (error.keyword === "enum" && Array.isArray(params.allowedValues)) {
    const allowed = params.allowedValues.filter((item): item is string => typeof item === "string").join(", ");
    if (allowed !== "") return `${where}: value is not allowed; allowed: ${allowed}`;
  }
  if (error.keyword === "enum" || error.keyword === "const" || error.keyword === "pattern") return `${where}: value is not allowed`;
  if (error.keyword === "minItems" || error.keyword === "maxItems" || error.keyword === "minLength" || error.keyword === "maxLength" || error.keyword === "minContains" || error.keyword === "maxContains") {
    return `${where}: value is out of range`;
  }
  return "";
}

function joinPointer(path: string, instancePath: string): string {
  const parts = instancePath.split("/").filter((part) => part !== "");
  let suffix = "";
  for (const part of parts) {
    const decoded = part.replaceAll("~1", "/").replaceAll("~0", "~");
    suffix += /^\d+$/.test(decoded) ? `[${decoded}]` : `.${decoded}`;
  }
  return `${path}${suffix}`;
}

function actionProblems(components: readonly unknown[]): string[] {
  const names = actionIds();
  const allowed = new Set(names);
  const problems: string[] = [];
  components.forEach((item, index) => {
    if (isRecord(item)) walkAction(item, `components[${index}]`, allowed, names, problems);
  });
  return problems;
}

function walkAction(
  record: Record<string, unknown>,
  path: string,
  allowed: ReadonlySet<string>,
  names: readonly string[],
  problems: string[],
): void {
  if ("action" in record) {
    const problem = actionProblem(`${path}.action`, record.action, allowed, names);
    if (problem !== undefined) problems.push(problem);
  }
  for (const [key, value] of Object.entries(record)) {
    if (key === "action") continue;
    if (Array.isArray(value)) {
      value.forEach((child, index) => {
        if (isRecord(child)) walkAction(child, `${path}.${key}[${index}]`, allowed, names, problems);
      });
    } else if (isRecord(value)) walkAction(value, `${path}.${key}`, allowed, names, problems);
  }
}

function actionProblem(path: string, action: unknown, allowed: ReadonlySet<string>, names: readonly string[]): string | undefined {
  if (typeof action === "string") return allowed.has(action) ? undefined : actionLine(path, action, names);
  if (isEventAction(action)) {
    const name = action.event.name;
    return typeof name === "string" && allowed.has(name) ? undefined : actionLine(`${path}.event.name`, typeof name === "string" ? name : "", names);
  }
  return actionLine(path, looseName(action), names);
}

function isEventAction(action: unknown): action is { event: { name?: unknown } } {
  if (!isRecord(action) || Object.keys(action).length !== 1 || !isRecord(action.event)) return false;
  const keys = Object.keys(action.event);
  return keys.length === 1 && keys[0] === "name";
}

function looseName(action: unknown): string {
  if (!isRecord(action)) return "";
  if (typeof action.name === "string") return action.name;
  if (isRecord(action.event) && typeof action.event.name === "string") return action.event.name;
  return "";
}

function diagramProblems(components: readonly unknown[]): string[] {
  const problems: string[] = [];
  components.forEach((item, index) => {
    if (!isRecord(item) || typeof item.diagram !== "string") return;
    const parsed = parseStateDiagram(item.diagram);
    if (!parsed.ok) {
      problems.push(diagramLine(`components[${index}].diagram`, parsed.line));
      return;
    }
    for (const line of parsed.dividerLines) problems.push(diagramLine(`components[${index}].diagram`, line));
  });
  return problems;
}

function diagramLine(path: string, line: number | undefined): string {
  return line === undefined ? `${path}: could not be parsed` : `${path}: line ${line} is not a transition`;
}

function actionIds(): string[] {
  return loadCatalog(catalogFile()).actions.map((action) => action.name);
}

function actionLine(path: string, name: string, allowed: readonly string[]): string {
  const shown = safeName.test(name) ? `'${name}'` : "that is not in the catalog";
  return `${path}: unknown action ${shown}; allowed: ${allowed.join(", ")}`;
}

function componentsFromMessages(messages: readonly unknown[]): unknown[] {
  const found: unknown[] = [];
  for (const message of messages) {
    if (!isRecord(message) || !isRecord(message.updateComponents)) continue;
    const components = message.updateComponents.components;
    if (Array.isArray(components)) found.push(...components);
  }
  return found;
}

function bedrockComponent(component: CatalogComponent): Record<string, unknown> {
  const properties: Record<string, unknown> = {
    id: { type: "string", minLength: 1, maxLength: 64 },
    component: { enum: [component.id] },
  };
  for (const [key, value] of Object.entries(component.properties)) properties[key] = inlineRefs(value, key === "action" ? "action" : "value");
  return {
    type: "object",
    additionalProperties: false,
    required: ["id", "component", ...component.required],
    properties,
  };
}

type RefRole = "value" | "action" | "event";

function inlineRefs(value: unknown, role: RefRole = "value"): unknown {
  if (Array.isArray(value)) return value.map((item) => inlineRefs(item, "value"));
  if (!isRecord(value)) return value;
  if (value.$ref === "#/$defs/text") return { type: "string", minLength: 1, maxLength: 400 };
  if (value.$ref === "#/$defs/longText") return { type: "string", minLength: 1, maxLength: 8000 };
  if (value.$ref === "#/$defs/id") {
    return role === "action" || role === "event" ? { type: "string", enum: actionIds() } : { type: "string", minLength: 1, maxLength: 64 };
  }
  const copy: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) copy[key] = inlineRefs(child, childRole(role, key));
  return copy;
}

function childRole(role: RefRole, key: string): RefRole {
  if (key === "action") return "action";
  if (role === "action" && key === "event") return "event";
  if (role === "event" && key === "name") return "event";
  return "value";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function buildSchema(catalog: ComponentCatalog): object {
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    title: "Trio graphical answer catalog",
    type: "array",
    minItems: 3,
    maxItems: 3,
    prefixItems: [{ $ref: "#/$defs/createSurface" }, { $ref: "#/$defs/updateComponents" }, { $ref: "#/$defs/updateDataModel" }],
    items: false,
    $defs: {
      text: { type: "string", minLength: 1, maxLength: 400, pattern: "^[^<>]*$" },
      longText: { type: "string", minLength: 1, maxLength: 8000, pattern: "^[^<]*$" },
      id: { type: "string", minLength: 1, maxLength: 64, pattern: "^[A-Za-z0-9][A-Za-z0-9._-]*$" },
      createSurface: {
        type: "object",
        additionalProperties: false,
        required: ["version", "createSurface"],
        properties: {
          version: { const: "v0.9" },
          createSurface: {
            type: "object",
            additionalProperties: false,
            required: ["surfaceId", "catalogId"],
            properties: {
              surfaceId: { const: "graphical" },
              catalogId: { const: "https://example.com/catalogs/trio-graphical/v1/catalog.json" },
            },
          },
        },
      },
      updateComponents: {
        type: "object",
        additionalProperties: false,
        required: ["version", "updateComponents"],
        properties: {
          version: { const: "v0.9" },
          updateComponents: {
            type: "object",
            additionalProperties: false,
            required: ["surfaceId", "components"],
            properties: {
              surfaceId: { const: "graphical" },
              components: {
                type: "array",
                minItems: 1,
                maxItems: 8,
                items: { oneOf: catalog.components.map((component) => componentSchema(component)) },
                contains: { type: "object", required: ["id"], properties: { id: { const: "root" } } },
                minContains: 1,
                maxContains: 1,
              },
            },
          },
        },
      },
      updateDataModel: {
        type: "object",
        additionalProperties: false,
        required: ["version", "updateDataModel"],
        properties: {
          version: { const: "v0.9" },
          updateDataModel: {
            type: "object",
            additionalProperties: false,
            required: ["surfaceId", "path", "value"],
            properties: {
              surfaceId: { const: "graphical" },
              path: { const: "/" },
              value: {
                type: "object",
                additionalProperties: false,
                required: ["title"],
                properties: { title: { $ref: "#/$defs/text" } },
              },
            },
          },
        },
      },
    },
  };
}

function componentSchema(component: CatalogComponent): object {
  return {
    type: "object",
    additionalProperties: false,
    required: ["id", "component", ...component.required],
    properties: {
      id: { $ref: "#/$defs/id" },
      component: { const: component.id },
      ...component.properties,
    },
  };
}
