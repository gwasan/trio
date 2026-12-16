import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MessageChannel, Worker, receiveMessageOnPort, type MessagePort } from "node:worker_threads";

import { parse } from "yaml";

import { checkJsonschemaBin } from "./check-config.ts";
import { isDirectRun } from "./is-main.ts";
import { repoRoot } from "./repo-root.ts";

const schemaRelative = "config/schema/spec.schema.json";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function specFiles(root: string): string[] {
  const found: string[] = [];
  for (const base of [join(root, "specs"), join(root, "template/fixtures/demo/specs")]) {
    if (!existsSync(base)) continue;
    for (const team of readdirSync(base).sort()) {
      if (team === "platform" || team.startsWith(".")) continue;
      const dir = join(base, team);
      if (!statSync(dir).isDirectory()) continue;
      for (const name of readdirSync(dir).sort()) {
        if (!name.endsWith(".md")) continue;
        const file = join(dir, name);
        if (statSync(file).isFile()) found.push(file);
      }
    }
  }
  return found;
}

function frontMatterYaml(text: string): string | undefined {
  if (!text.startsWith("---\n")) return undefined;
  const end = text.indexOf("\n---", 4);
  if (end < 0) return undefined;
  const yaml = text.slice(4, end);
  return yaml.trim() === "" ? undefined : yaml;
}

type SchemaClient = {
  readonly port: MessagePort;
  readonly flag: Int32Array;
};

let schemaClient: SchemaClient | undefined;

function schemaWorkerUrl(): URL {
  // The source tree runs the TypeScript worker. The dist build emits the JavaScript worker.
  const here = fileURLToPath(import.meta.url);
  const dir = dirname(here);
  const preferred = here.endsWith(".ts") ? "spec-schema-thread.ts" : "spec-schema-thread.js";
  const alternate = preferred.endsWith(".ts") ? "spec-schema-thread.js" : "spec-schema-thread.ts";
  const file = existsSync(join(dir, preferred)) ? join(dir, preferred) : join(dir, alternate);
  return pathToFileURL(file);
}

function schemaClientFor(): SchemaClient {
  if (schemaClient !== undefined) return schemaClient;
  const sab = new SharedArrayBuffer(4);
  const flag = new Int32Array(sab);
  const { port1, port2 } = new MessageChannel();
  const worker = new Worker(schemaWorkerUrl(), {
    execArgv: ["--experimental-strip-types"],
    workerData: { sab, port: port2 },
    transferList: [port2],
  });
  worker.unref();
  schemaClient = { port: port1, flag };
  return schemaClient;
}

function schemaDetail(bin: string, schema: string, doc: unknown): string {
  const client = schemaClientFor();
  Atomics.store(client.flag, 0, 0);
  client.port.postMessage({ bin, schema, doc });
  const wait = Atomics.wait(client.flag, 0, 0, 15000);
  if (wait === "timed-out") throw new Error("Fix: the spec schema check did not answer.");
  const message = receiveMessageOnPort(client.port);
  if (message === undefined) throw new Error("Fix: the spec schema check returned nothing.");
  const parsed = JSON.parse(message.message as string) as { ok?: boolean; detail?: string };
  if (parsed.ok === true) return "";
  return parsed.detail ?? "schema";
}

export function specFrontMatterProblems(root: string, schemaRoot: string = root): string[] {
  const files = specFiles(root);
  if (files.length === 0) return [];
  const schema = join(schemaRoot, schemaRelative);
  if (!existsSync(schema)) return [`Fix: ${schemaRelative} is missing.`];
  const kinds = evidenceKinds(schema);
  const bin = checkJsonschemaBin(schemaRoot);
  const problems: string[] = [];
  for (const file of files) {
    const rel = relative(root, file);
    const yaml = frontMatterYaml(readFileSync(file, "utf8"));
    if (yaml === undefined) {
      problems.push(`Fix: ${rel} has no front matter.`);
      continue;
    }
    let doc: unknown;
    try {
      doc = parse(yaml);
    } catch {
      problems.push(`Fix: ${rel} front matter is not valid YAML.`);
      continue;
    }
    if (!isRecord(doc)) {
      problems.push(`Fix: ${rel} front matter must be a mapping.`);
      continue;
    }
    const detail = schemaDetail(bin, schema, doc);
    if (detail !== "") {
      problems.push(`Fix: ${rel} front matter does not match ${schemaRelative}. ${detail}`);
    }
    const stem = basename(file, ".md");
    const team = basename(join(file, ".."));
    if (typeof doc.identifier === "string" && doc.identifier !== stem) {
      problems.push(`Fix: ${rel} identifier must equal ${stem}.`);
    }
    if (typeof doc.team === "string" && doc.team !== team) {
      problems.push(`Fix: ${rel} team must equal ${team}.`);
    }
    problems.push(...missingCitedFiles(root, rel, doc, kinds));
  }
  return problems;
}

function isRepoFile(root: string, ref: string): boolean {
  if (ref === "" || ref.startsWith("/") || ref.includes("\\") || ref.split("/").includes("..")) return false;
  const absolute = join(root, ref);
  const fromRoot = relative(root, absolute);
  if (fromRoot.startsWith("..") || isAbsolute(fromRoot)) return false;
  return existsSync(absolute) && statSync(absolute).isFile();
}

function evidenceKinds(schemaPath: string): ReadonlySet<string> {
  const parsed: unknown = JSON.parse(readFileSync(schemaPath, "utf8"));
  const defs = isRecord(parsed) ? parsed.$defs : undefined;
  const evidence = isRecord(defs) ? defs.evidence : undefined;
  const properties = isRecord(evidence) ? evidence.properties : undefined;
  const kind = isRecord(properties) ? properties.kind : undefined;
  const values = isRecord(kind) ? kind.enum : undefined;
  if (!Array.isArray(values) || values.length === 0) {
    throw new Error(`Fix: ${schemaRelative} evidence kind has no enum.`);
  }
  const kinds: string[] = [];
  for (const item of values) {
    if (typeof item !== "string" || item === "") {
      throw new Error(`Fix: ${schemaRelative} evidence kind has no enum.`);
    }
    kinds.push(item);
  }
  return new Set(kinds);
}

function missingCitedFiles(
  root: string,
  rel: string,
  doc: Record<string, unknown>,
  kinds: ReadonlySet<string>,
): string[] {
  const problems: string[] = [];
  if (Array.isArray(doc.evidence)) {
    for (const item of doc.evidence) {
      if (!isRecord(item) || typeof item.kind !== "string" || !kinds.has(item.kind)) continue;
      if (typeof item.ref !== "string" || item.ref === "") continue;
      if (!isRepoFile(root, item.ref)) problems.push(`Fix: ${rel} evidence ref is not a file in the repo.`);
    }
  }
  if (Array.isArray(doc.checks)) {
    for (const item of doc.checks) {
      if (!isRecord(item) || item.screen !== true || typeof item.path !== "string" || item.path.startsWith("/")) continue;
      if (!isRepoFile(root, item.path)) problems.push(`Fix: ${rel} screen path is not a file in the repo.`);
    }
  }
  return problems;
}

if (isDirectRun(import.meta.url)) {
  try {
    const problems = specFrontMatterProblems(repoRoot(import.meta.url));
    if (problems.length === 0) {
      console.log("specs: ok");
    } else {
      for (const problem of problems) console.error(problem);
      process.exit(1);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "spec check failed";
    console.error(message.startsWith("Fix:") ? message : `Fix: ${message}`);
    process.exit(1);
  }
}
