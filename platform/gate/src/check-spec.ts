import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, join, relative } from "node:path";

import { parse } from "yaml";

import { checkJsonschemaBin, validateSchema } from "./check-config.ts";
import { isDirectRun } from "./is-main.ts";
import { repoRoot } from "./repo-root.ts";
import { createTempDir, deleteTempDir } from "./temp-dir.ts";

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

function schemaDetail(message: string): string {
  return message
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("Fix:"))
    .join(" ");
}

export function specFrontMatterProblems(root: string, schemaRoot: string = root): string[] {
  const files = specFiles(root);
  if (files.length === 0) return [];
  const schema = join(schemaRoot, schemaRelative);
  if (!existsSync(schema)) return [`Fix: ${schemaRelative} is missing.`];
  const bin = checkJsonschemaBin(schemaRoot);
  const scratch = createTempDir("trio-spec-schema-");
  const problems: string[] = [];
  try {
    files.forEach((file, index) => {
      const rel = relative(root, file);
      const yaml = frontMatterYaml(readFileSync(file, "utf8"));
      if (yaml === undefined) {
        problems.push(`Fix: ${rel} has no front matter.`);
        return;
      }
      let doc: unknown;
      try {
        doc = parse(yaml);
      } catch {
        problems.push(`Fix: ${rel} front matter is not valid YAML.`);
        return;
      }
      if (!isRecord(doc)) {
        problems.push(`Fix: ${rel} front matter must be a mapping.`);
        return;
      }
      const yamlPath = join(scratch, `${index}.yaml`);
      writeFileSync(yamlPath, yaml);
      const checked = validateSchema(bin, schema, yamlPath);
      if (!checked.ok) {
        problems.push(
          `Fix: ${rel} front matter does not match ${schemaRelative}. ${schemaDetail(checked.message)}`,
        );
      }
      const stem = basename(file, ".md");
      const team = basename(join(file, ".."));
      if (typeof doc.identifier === "string" && doc.identifier !== stem) {
        problems.push(`Fix: ${rel} identifier must equal ${stem}.`);
      }
      if (typeof doc.team === "string" && doc.team !== team) {
        problems.push(`Fix: ${rel} team must equal ${team}.`);
      }
    });
  } finally {
    deleteTempDir(scratch);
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
