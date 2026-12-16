import { loadCatalog, type CatalogComponent, type ComponentCatalog } from "./catalog.ts";
import { surface } from "./messages.ts";
import { catalogFile } from "./paths.ts";
import { containsHostile, schemaAccepts } from "./schema-core.ts";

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

/** Accept a render-tool object only when the wrapped catalog messages validate. */
export function acceptRenderInput(input: Record<string, unknown>): unknown[] | undefined {
  if (Array.isArray(input.messages) && validateCatalog(input.messages)) return input.messages;
  if (!Array.isArray(input.components) || typeof input.title !== "string") return undefined;
  if (containsHostile(input)) return undefined;
  const components = input.components.filter((item): item is Record<string, unknown> => isRecord(item));
  if (components.length !== input.components.length) return undefined;
  const messages = surface(components, input.title);
  return validateCatalog(messages) ? messages : undefined;
}

function bedrockComponent(component: CatalogComponent): Record<string, unknown> {
  const properties: Record<string, unknown> = {
    id: { type: "string", minLength: 1, maxLength: 64 },
    component: { enum: [component.id] },
  };
  for (const [key, value] of Object.entries(component.properties)) properties[key] = inlineRefs(value);
  return {
    type: "object",
    additionalProperties: false,
    required: ["id", "component", ...component.required],
    properties,
  };
}

function inlineRefs(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => inlineRefs(item));
  if (!isRecord(value)) return value;
  if (value.$ref === "#/$defs/text") return { type: "string", minLength: 1, maxLength: 400 };
  if (value.$ref === "#/$defs/longText") return { type: "string", minLength: 1, maxLength: 8000 };
  if (value.$ref === "#/$defs/id") return { type: "string", minLength: 1, maxLength: 64 };
  const copy: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) copy[key] = inlineRefs(child);
  return copy;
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
