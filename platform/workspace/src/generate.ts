import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";

import { z } from "zod";

import type { ModelProvider } from "../../model-provider/src/index.ts";

const manifestSchema = z
  .object({
    files: z
      .array(
        z
          .object({
            path: z.string().min(1).max(240),
            content: z.string().max(200_000),
          })
          .strict(),
      )
      .min(1)
      .max(80),
    summary: z.string().min(1).max(2000),
    testCommand: z.string().min(1).max(240),
    dockerfilePath: z.string().min(1).max(240),
  })
  .strict();

export type FileManifest = z.infer<typeof manifestSchema>;

export type GenerateResult = {
  readonly ok: boolean;
  readonly unavailable: boolean;
  readonly detail: string;
  readonly summary: string;
  readonly files: readonly string[];
  readonly testOutput: string;
};

const CREDENTIALS_UNAVAILABLE =
  /credentials could not be read|did not provide credentials|OpenAI-compatible API key/i;

export function credentialsUnavailable(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error);
  return CREDENTIALS_UNAVAILABLE.test(text);
}

const SECRET =
  /(?:AKIA|ASIA)[0-9A-Z]{16}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|aws_secret_access_key\s*[:=]/i;

export function safeRelativePath(path: string): boolean {
  if (path === "" || path.startsWith("/") || path.includes("\\") || path.includes("\0") || path.includes(":")) return false;
  const parts = path.split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) return false;
  if (parts[0] === ".git") return false;
  return true;
}

function secretProblem(path: string, content: string): string | undefined {
  if (SECRET.test(content) || SECRET.test(path)) return `Fix: ${path} contains a hardcoded secret.`;
  return undefined;
}

export function extractJsonObject(text: string): unknown {
  const trimmed = text.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed)?.[1]?.trim();
  const candidate = fenced ?? trimmed;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("Fix: the model reply was not a JSON object.");
  return JSON.parse(candidate.slice(start, end + 1)) as unknown;
}

export function parseManifest(text: string): FileManifest {
  const parsed = manifestSchema.safeParse(extractJsonObject(text));
  if (!parsed.success) throw new Error("Fix: the model reply did not match the file manifest schema.");
  for (const file of parsed.data.files) {
    if (!safeRelativePath(file.path)) throw new Error(`Fix: refused to write ${file.path}.`);
    const secret = secretProblem(file.path, file.content);
    if (secret !== undefined) throw new Error(secret);
  }
  if (!safeRelativePath(parsed.data.dockerfilePath)) throw new Error("Fix: dockerfilePath must be a relative path.");
  if (!allowedTestCommand(parsed.data.testCommand)) throw new Error("Fix: testCommand must be a local node, npm, or pnpm test command.");
  return parsed.data;
}

function allowedTestCommand(command: string): boolean {
  if (/[;&|`$<>]/.test(command)) return false;
  return /^(?:node|npm|pnpm)\b/.test(command.trim());
}

export function inspectCheckout(root: string): string {
  const files: string[] = [];
  const stack = [root];
  while (stack.length > 0 && files.length < 200) {
    const dir = stack.pop();
    if (dir === undefined) continue;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === ".git" || entry.name === "dist") continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(path);
        continue;
      }
      files.push(relative(root, path).replaceAll("\\", "/"));
    }
  }
  files.sort();
  const keyNames = ["README.md", "package.json", "Dockerfile", "trio.config.yaml"];
  const snippets: string[] = [];
  for (const name of [...keyNames, ...files.filter((file) => /\.(?:js|ts|mjs|json|md)$/.test(file)).slice(0, 12)]) {
    const path = join(root, name);
    if (!existsSync(path) || snippets.some((item) => item.startsWith(`## ${name}\n`))) continue;
    snippets.push(`## ${name}\n${readFileSync(path, "utf8").slice(0, 1500)}`);
  }
  return [`Files:\n${files.join("\n") || "(empty)"}`, ...snippets].join("\n\n");
}

function dockerfileValid(root: string, dockerfilePath: string): boolean {
  const path = join(root, dockerfilePath);
  if (!existsSync(path)) return false;
  const text = readFileSync(path, "utf8");
  return /^\s*FROM\s+\S+/m.test(text) && text.trim() !== "";
}

function hasTests(root: string, files: readonly string[]): boolean {
  if (files.some((file) => /\.(?:test|spec)\.(?:ts|js|mjs)$/.test(file) || file.startsWith("tests/"))) return true;
  return existsSync(join(root, "tests"));
}

function runTests(root: string, command: string): { ok: boolean; out: string } {
  const parts = command.trim().split(/\s+/);
  const bin = parts[0];
  if (bin === undefined) return { ok: false, out: "Fix: testCommand is empty." };
  const result = spawnSync(bin, parts.slice(1), {
    cwd: root,
    encoding: "utf8",
    timeout: 60_000,
    env: { ...process.env, CI: "1" },
  });
  const out = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
  return { ok: result.status === 0, out: out === "" ? `exit ${result.status ?? "missing"}` : out };
}

function writeManifest(root: string, manifest: FileManifest): void {
  for (const file of manifest.files) {
    const path = join(root, file.path);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, file.content.endsWith("\n") ? file.content : `${file.content}\n`);
  }
}

function engineerPrompt(input: {
  readonly team: string;
  readonly title: string;
  readonly repoContext: string;
  readonly issues: string;
  readonly repair?: string;
}): string {
  return [
    "You are the Trio Engineer. Return only JSON with keys files, summary, testCommand, dockerfilePath.",
    "files is an array of { path, content }. Paths are relative. Do not write inside .git or use parent directory segments.",
    "Follow Inverse Pyramid: deterministic code, strict schemas, layered automated tests.",
    "Ship a modular runnable app, a Dockerfile with a /health HTTP endpoint, and a local test command.",
    "Extend the existing repository. Do not delete or overwrite another team's files unless the brief requires an integration edit.",
    `Team: ${input.team}`,
    `Feature brief: ${input.title}`,
    input.issues === "" ? "Open handoff issues: none listed." : `Open handoff issues:\n${input.issues}`,
    `Repository context:\n${input.repoContext}`,
    input.repair === undefined ? "" : `Repair the previous attempt. Exact error:\n${input.repair}`,
  ]
    .filter((line) => line !== "")
    .join("\n\n");
}

export async function generateProduct(input: {
  readonly checkout: string;
  readonly team: string;
  readonly title: string;
  readonly provider: ModelProvider;
  readonly issues?: string;
}): Promise<GenerateResult> {
  let repair: string | undefined;
  let lastError = "Fix: code generation did not run.";
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const reply = await input.provider.complete({
        message: engineerPrompt({
          team: input.team,
          title: input.title,
          repoContext: inspectCheckout(input.checkout),
          issues: input.issues ?? "",
          ...(repair === undefined ? {} : { repair }),
        }),
        maxTokens: 8192,
        timeoutMs: 90_000,
      });
      const manifest = parseManifest(reply);
      writeManifest(input.checkout, manifest);
      if (!dockerfileValid(input.checkout, manifest.dockerfilePath)) {
        throw new Error(`Fix: ${manifest.dockerfilePath} is missing or is not a valid Dockerfile.`);
      }
      if (!hasTests(input.checkout, manifest.files.map((file) => file.path))) {
        throw new Error("Fix: add automated tests for the product.");
      }
      const tested = runTests(input.checkout, manifest.testCommand);
      if (!tested.ok) throw new Error(`Fix: automated tests failed.\n${tested.out}`);
      return {
        ok: true,
        unavailable: false,
        detail: tested.out.slice(0, 500) || "Automated tests passed.",
        summary: manifest.summary,
        files: manifest.files.map((file) => file.path),
        testOutput: tested.out,
      };
    } catch (error) {
      lastError = error instanceof Error ? error.message : "Fix: code generation failed.";
      if (credentialsUnavailable(error) && repair === undefined) {
        return { ok: false, unavailable: true, detail: lastError, summary: "", files: [], testOutput: lastError };
      }
      repair = lastError;
    }
  }
  return { ok: false, unavailable: false, detail: lastError, summary: "", files: [], testOutput: lastError };
}
