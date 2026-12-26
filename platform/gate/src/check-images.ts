import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

import { isDirectRun } from "./is-main.ts";
import { repoRoot } from "./repo-root.ts";
import { isDeclaredBuildOutput } from "./stack-profile.ts";

const digest = /@sha256:[a-f0-9]{64}$/;
const mirrors = new Set(["public.ecr.aws", "ghcr.io"]);

export type ImageHit = { readonly line: number; readonly image: string };

/** The image named by a FROM or image: line. A compose default is the part after `:-`. */
export function imageToken(raw: string): string | undefined {
  const trimmed = raw.trim().replace(/^["']|["']$/g, "");
  if (trimmed === "" || trimmed === "scratch") return undefined;
  const fallback = /^\$\{[A-Za-z0-9_]+:-([^}]+)\}$/.exec(trimmed);
  if (fallback?.[1] !== undefined) return fallback[1].trim();
  if (trimmed.includes("${") || trimmed.includes("{{")) return trimmed;
  return trimmed;
}

function registryHost(image: string): string | undefined {
  const name = image.split("@")[0]?.split(":")[0] ?? "";
  const first = name.split("/")[0] ?? "";
  if (first.includes(".") || first === "localhost") return first;
  return undefined;
}

function isLocalBuild(image: string): boolean {
  const name = image.split("@")[0]?.split(":")[0] ?? "";
  if (name.includes("/") || name.includes(".")) return false;
  return name === "trio-app" || name.startsWith("trio-");
}

/** A pulled image must be a no-login mirror pinned by digest. Local trio tags are builds, not pulls. */
export function imageReferenceProblem(image: string): string | undefined {
  if (image.includes("${") || image.includes("{{")) {
    return "image reference is not a pinned literal.";
  }
  if (image === "scratch" || isLocalBuild(image)) return undefined;
  const host = registryHost(image);
  const shown = image.replace(/^[^/\s]+:[^@/\s]*@/, "");
  if (host === undefined || host === "docker.io" || host === "index.docker.io" || host === "registry-1.docker.io") {
    return `image ${shown} is a docker.io reference. Use a no-login mirror pinned by digest.`;
  }
  if (!mirrors.has(host)) {
    return `image ${shown} is not a no-login mirror. Use public.ecr.aws or ghcr.io pinned by digest.`;
  }
  if (!digest.test(image)) return `image ${shown} is not pinned by digest.`;
  return undefined;
}

function hitsIn(text: string, rel: string): ImageHit[] {
  const hits: ImageHit[] = [];
  const lines = text.split("\n");
  let imageIndent = -1;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (line.trim().startsWith("#")) continue;
    const from = /^\s*FROM\s+(?:--platform=\S+\s+)?(\S+)/i.exec(line);
    const image = /^\s*image:\s*(\S+)/.exec(line);
    const indent = line.match(/^\s*/)?.[0].length ?? 0;
    if (imageIndent >= 0 && line.trim() !== "" && indent <= imageIndent) imageIndent = -1;
    if (/^\s*image:\s*$/.test(line)) {
      imageIndent = indent;
      continue;
    }
    const repository = imageIndent >= 0 ? /^\s*repository:\s*(\S+)/.exec(line) : null;
    const raw = from?.[1] ?? image?.[1] ?? repository?.[1];
    if (raw === undefined) continue;
    const token = imageToken(raw);
    if (token === undefined) continue;
    hits.push({ line: index + 1, image: token });
    if (!rel.endsWith(".yaml") && !rel.endsWith(".yml")) imageIndent = -1;
  }
  return hits;
}

function consider(root: string, rel: string): boolean {
  if (rel.includes("node_modules") || isDeclaredBuildOutput(root, rel)) return false;
  const base = rel.split("/").pop() ?? "";
  if (base === "Dockerfile" || base.endsWith(".Dockerfile") || base.startsWith("Dockerfile")) return true;
  if (base.includes("compose") && (base.endsWith(".yml") || base.endsWith(".yaml"))) return true;
  if (base === "values.yaml" && (rel.startsWith("deploy/") || rel.startsWith("template/"))) return true;
  if (rel.startsWith(".github/workflows/") && (base.endsWith(".yml") || base.endsWith(".yaml"))) return true;
  if (base.endsWith(".sh") || (rel.startsWith("scripts/") && base.endsWith(".mjs"))) return true;
  return false;
}

function walk(dir: string, root: string, files: string[]): void {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === ".git" || name === ".pnpm-shared-store") continue;
    const path = join(dir, name);
    const rel = relative(root, path).replaceAll("\\", "/");
    if (isDeclaredBuildOutput(root, rel)) continue;
    if (statSync(path).isDirectory()) {
      walk(path, root, files);
      continue;
    }
    if (consider(root, rel)) files.push(path);
  }
}

export function imageProblems(root: string): string[] {
  const files: string[] = [];
  walk(root, root, files);
  const problems: string[] = [];
  for (const file of files) {
    const rel = relative(root, file).replaceAll("\\", "/");
    const text = readFileSync(file, "utf8");
    const lines = text.split("\n");
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index] ?? "";
      if (line.trim().startsWith("#")) continue;
      if (/\bdocker\s+login\b/.test(line)) {
        problems.push(`Fix: ${rel}:${index + 1} runs docker login. Pull from a no-login mirror instead.`);
      }
    }
    for (const hit of hitsIn(text, rel)) {
      const problem = imageReferenceProblem(hit.image);
      if (problem !== undefined) problems.push(`Fix: ${rel}:${hit.line} ${problem}`);
    }
  }
  return problems;
}

if (isDirectRun(import.meta.url)) {
  const problems = imageProblems(repoRoot(import.meta.url));
  if (problems.length === 0) {
    console.log("images: ok");
  } else {
    for (const problem of problems) console.error(problem);
    process.exit(1);
  }
}
