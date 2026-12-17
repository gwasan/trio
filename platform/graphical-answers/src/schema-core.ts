import { Ajv2020 } from "ajv/dist/2020.js";

const hostile = /<|javascript:|\bon[a-z]+\s*=/i;
const compiled = new WeakMap<object, (data: unknown) => boolean>();

export function containsHostile(value: unknown): boolean {
  if (typeof value === "string") return hostile.test(value);
  if (typeof value === "number") return !Number.isFinite(value);
  if (typeof value !== "object" || value === null) return false;
  if (Array.isArray(value)) return value.some((item) => containsHostile(item));
  return Object.entries(value).some(([key, child]) => hostile.test(key) || containsHostile(child));
}

function validator(schema: object): (data: unknown) => boolean {
  const cached = compiled.get(schema);
  if (cached !== undefined) return cached;
  const ajv = new Ajv2020({ strict: false, allErrors: false });
  const check = ajv.compile(schema);
  const run = (data: unknown): boolean => {
    try {
      return check(data) === true;
    } catch {
      return false;
    }
  };
  compiled.set(schema, run);
  return run;
}

export function schemaAccepts(schema: object, value: unknown): boolean {
  return validator(schema)(value);
}

/**
 * Renders agent output only after the catalog schema accepts it.
 * A failed check does not call render.
 */
export function acceptForRender(
  schema: object,
  value: unknown,
  render: (messages: readonly unknown[]) => void,
): boolean {
  if (containsHostile(value) || !schemaAccepts(schema, value) || !Array.isArray(value)) return false;
  render(value);
  return true;
}
