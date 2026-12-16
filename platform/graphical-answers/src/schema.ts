import { catalogFile } from "./paths.ts";
import { loadCatalog, type CatalogComponent, type ComponentCatalog } from "./catalog.ts";
import { containsHostile, schemaAccepts } from "./schema-core.ts";

let document: object | undefined;

export function catalogSchema(): object {
  if (document !== undefined) return document;
  document = buildSchema(loadCatalog(catalogFile()));
  return document;
}

export function validateCatalog(value: unknown): boolean {
  return !containsHostile(value) && schemaAccepts(catalogSchema(), value);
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
