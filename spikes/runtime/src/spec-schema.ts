import Ajv2020Default from "ajv/dist/2020.js";

import { existsSync, fileURLToPath, path, readFileSync, statSync } from "./scheduler.js";

// ajv's published types describe a CommonJS module object. Node loads the class.
const Ajv2020 = Ajv2020Default as unknown as new (options?: { allErrors?: boolean; strict?: boolean }) => {
  compile: (schema: object) => (data: unknown) => boolean;
};

type Compiled = {
  readonly file: string;
  readonly mtimeMs: number;
  readonly validate: (data: unknown) => boolean;
};

let compiled: Compiled | undefined;

/** The schema file is the spec shape. A packed runtime carries a copy of this file. */
export function specSchemaFile(from: string = import.meta.url): string {
  let dir = path.dirname(fileURLToPath(from));
  for (let hop = 0; hop < 8; hop += 1) {
    const candidate = path.join(dir, "config", "schema", "spec.schema.json");
    if (existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error("Fix: config/schema/spec.schema.json is missing.");
}

function validator(): (data: unknown) => boolean {
  const file = specSchemaFile();
  const mtimeMs = statSync(file).mtimeMs;
  if (compiled !== undefined && compiled.file === file && compiled.mtimeMs === mtimeMs) return compiled.validate;
  const schema = JSON.parse(readFileSync(file, "utf8")) as object;
  const validate = new Ajv2020({ allErrors: true, strict: false }).compile(schema);
  compiled = { file, mtimeMs, validate };
  return validate;
}

/** Empty when the document matches the schema. The message does not repeat document values. */
export function specDocumentProblems(doc: unknown): string {
  return validator()(doc) ? "" : "Fix: the spec front matter does not match config/schema/spec.schema.json.";
}
