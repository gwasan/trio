# Add a catalog component

The catalog file is the only place a component is declared. The agent (`src/answer.ts`, `src/compose.ts`), the portal route, and the validator (`src/schema.ts`) do not name components. A new trio component is one catalog entry and one renderer.

1. Add an entry to `catalog/components.yaml`.
   - `id` is the component name.
   - `kind` is `trio` for a component this repository draws, or `basic` for a component already implemented by the A2UI basic catalog. A basic entry needs no renderer.
   - `description` is what the model reads. The live render tool's input schema is generated from these entries, so a new component does not require a model-client edit.
   - `cues` are short phrases the fixture composer uses when no model is configured. Do not paste evaluation sentences into cues.
   - `required` and `properties` are the JSON Schema for the component props. The validator builds its schema from these properties. String props should use the shared `text`, `longText`, or `id` refs.
   - `bind` tells the fixture composer how to fill props from a tool result. Ops already implemented: `literal`, `from` (`title`, `tool`, `diagram`, `states`), `keys`, `records`, `fields`, `count`, `by` plus `label`, `enum_cue`, and `series`.
2. Add `src/renderers/<Id>.ts`. The file name is the component id. Export `renderer` from `createComponentImplementation`. The bundler picks up every `src/renderers/*.ts` file except `load.ts`. Do not edit the agent, the portal, or the validator.
3. Copy `tests/component.template.ts` to `tests/<id>.test.ts`. Replace `COMPONENT` with the component id.

`pnpm test` then checks that a sample of the new component validates, a hostile string is not rendered, and the renderer module loads.
