import { spawnSync } from "node:child_process";
import { cpSync, existsSync, globSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";

import { z } from "zod";

import type { ModelProvider } from "../../model-provider/src/index.ts";
import { resolveStackAdapter } from "./adapters/index.ts";
import { deployableApps, ensureTurborepoTestSetup, isTurboAppsMonorepo, monorepoDockerfileProblems } from "./monorepo-apps.ts";
import { ensurePlaywrightLintRules, preRunProductGate } from "./scaffold-prepare.ts";
import { browserAppsInScope } from "./journey-match.ts";
import { loadProductPolicyFile } from "./policy.ts";
import {
  attachProductGate,
  bootProductHttp,
  generatedTestProblems,
  productCharterProblems,
  productCheckEnv,
  productDockerfileProblems,
  productGateScript,
  workflowText,
  productNameScanHint,
} from "./product-gate.ts";
import { formatCharterContext, loadResolvedCharter, writeCharterSnapshot } from "./charter.ts";
import { supportsToolCalling, type GateEvaluation } from "./builder-driver.ts";
import { deliveryStampProblem } from "./gate-stamp.ts";
import { loopHealthTeamDir, readLoopHealthRecords, recordLoopHealthAttempt } from "./loop-health.ts";
import { COST_CAP_MESSAGE, costCapReached, setCostPhase } from "./cost-control.ts";
import { paidAttemptLaunchFromEnvironment } from "./model-policy.ts";
import { resolveBuilderDriver, selectBuilderDriver } from "./opencode-driver.ts";
import { emptyDeliveryProblems, extractFrontendCalls, isDeliveryMetadataPath, prepareSiblingContracts, siblingContractProblems } from "./sibling-contracts.ts";
import { crossTeamDependencies, loadTeamScope, UnownedRouteError, ownershipDependencies, recordDependencies, siblingScopeRoots, type CrossTeamDependency } from "./cross-team-dependency.ts";
import type { Call } from "./contract-analysis.ts";
import { ownershipOverlapProblems, pathOwnershipProblems, pathOwnershipReadOnlyContext, preparePathOwnership, type PathOwnershipConfig } from "./path-ownership.ts";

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
    dockerfilePath: z.string().max(240).optional(),
  })
  .strict();

export type FileManifest = Omit<z.infer<typeof manifestSchema>, "dockerfilePath"> & { dockerfilePath: string };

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

function stripOuterFence(text: string): string {
  let candidate = text.trim();
  if (/^```(?:json)?(?:\s|$)/i.test(candidate)) {
    candidate = candidate.replace(/^```(?:json)?\s*/i, "");
    if (candidate.endsWith("```")) candidate = candidate.slice(0, -3).trim();
  }
  return candidate;
}

function sliceBalancedObject(text: string): string {
  const start = text.indexOf("{");
  if (start < 0) throw new Error("Fix: the model reply was not a JSON object.");
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (char === "\\") {
        escaped = true;
        continue;
      }
      if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === "{") depth += 1;
    if (char === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(start, index + 1);
    }
  }
  throw new Error("Fix: the model reply was not a JSON object.");
}

export function extractJsonObject(text: string): unknown {
  const candidate = stripOuterFence(text);
  return JSON.parse(sliceBalancedObject(candidate)) as unknown;
}

export function normalizeDockerfilePath(path: string | undefined, files: readonly { readonly path: string }[]): string {
  let value = (path ?? "").trim().replaceAll("\\", "/");
  while (value.startsWith("./")) value = value.slice(2);
  while (value.startsWith("/")) value = value.slice(1);
  if (value === "") {
    const found = files.find((file) => file.path === "Dockerfile" || file.path.endsWith("/Dockerfile"));
    if (found !== undefined) value = found.path;
  }
  return value;
}

const TEST_FAILURE_CAP = 2500;
const REPAIR_FAILURE_CAP = 1200;
const FILE_SNIPPET_CAP = 1500;
const INSPECT_FILE_CAP = 8000;
const INSPECT_TOTAL_CAP = 32_000;
const INSPECT_MAX_FILES = 20;
const FAILING_TEST_SNIPPET_CAP = 4000;
const FAILING_CONTEXT_CAP = 16_000;
const MAX_GENERATION_ATTEMPTS = 5;

export function capText(text: string, max: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= max) return trimmed;
  const keep = Math.max(0, max - 14);
  return `${trimmed.slice(0, keep).trimEnd()}\n…[truncated]`;
}

const FAILURE_LINE_PATTERN =
  /(?:^\s*not ok\b|\bAssertionError\b|\bERR_ASSERTION\b|\bError:\s|\bTypeError:\b|\bReferenceError:\b|\bSyntaxError:\b|\bFAIL\b|\bfailed\b|^#\s*fail\b|\bType error:\b|\bTEST_TIMEOUT\b)/i;

export function extractFailureLines(text: string): string {
  const rawLines = text.split(/\r?\n/);
  const picked = new Set<number>();
  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i] ?? "";
    if (!FAILURE_LINE_PATTERN.test(line)) continue;
    const start = Math.max(0, i - 1);
    const end = Math.min(rawLines.length - 1, i + 5);
    for (let j = start; j <= end; j += 1) picked.add(j);
  }
  if (picked.size === 0) return "";
  return [...picked]
    .sort((a, b) => a - b)
    .map((index) => rawLines[index] ?? "")
    .join("\n")
    .trim();
}

function hasUncoveredFailure(failureExcerpt: string, covered: string): boolean {
  if (failureExcerpt === "") return false;
  return failureExcerpt
    .split(/\r?\n/)
    .some((line) => FAILURE_LINE_PATTERN.test(line) && !covered.includes(line.trim()));
}

export function capTestFailure(text: string, max: number): string {
  const trimmed = text.trim();
  if (max <= 0) return "";
  if (trimmed.length <= max) return trimmed;
  const marker = "\n…[truncated]…\n";
  if (max <= marker.length) return trimmed.slice(trimmed.length - max);
  const budget = max - marker.length;
  const headLen = Math.max(0, Math.floor(budget * 0.25));
  const tailLen = budget - headLen;
  const head = trimmed.slice(0, headLen);
  const tail = trimmed.slice(trimmed.length - tailLen);
  const failureLines = extractFailureLines(trimmed);
  if (hasUncoveredFailure(failureLines, `${head}\n${tail}`) && max > marker.length * 2 + 40) {
    const multiBudget = max - marker.length * 2;
    const smallHeadLen = Math.max(0, Math.floor(multiBudget * 0.15));
    const failureBudget = Math.max(1, Math.floor(multiBudget * 0.55));
    const smallTailLen = Math.max(0, multiBudget - smallHeadLen - failureBudget);
    const failurePart = failureLines.slice(0, failureBudget).trimEnd();
    return `${trimmed.slice(0, smallHeadLen)}${marker}${failurePart}${marker}${trimmed.slice(trimmed.length - smallTailLen)}`;
  }
  return `${head}${marker}${tail}`;
}

export function capRepairExcerpt(text: string, max: number = REPAIR_FAILURE_CAP): string {
  const trimmed = text.trim();
  if (max <= 0) return "";
  if (trimmed.length <= max) return trimmed;
  const marker = "…[truncated]…\n";
  if (max <= marker.length) return trimmed.slice(trimmed.length - max);
  const tail = trimmed.slice(trimmed.length - (max - marker.length));
  const failureLines = extractFailureLines(trimmed);
  if (hasUncoveredFailure(failureLines, tail) && max > marker.length * 2 + 40) {
    const sep = "\n…[truncated]…\n";
    const multiBudget = max - marker.length - sep.length;
    const failureBudget = Math.max(1, Math.floor(multiBudget * 0.6));
    const tailBudget = Math.max(0, multiBudget - failureBudget);
    const failurePart = failureLines.slice(0, failureBudget).trimEnd();
    return `${marker}${failurePart}${sep}${trimmed.slice(trimmed.length - tailBudget)}`;
  }
  return `${marker}${tail}`;
}

function schemaIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.length === 0 ? "manifest" : issue.path.join(".")}: ${issue.message}`)
    .join("; ");
}

function trimLongSummary(extracted: unknown): unknown {
  if (extracted === null || typeof extracted !== "object" || Array.isArray(extracted)) return extracted;
  const record = extracted as Record<string, unknown>;
  if (typeof record.summary !== "string" || record.summary.length <= 2000) return extracted;
  return { ...record, summary: record.summary.slice(0, 2000) };
}

function stripManifestFence(text: string): string {
  let candidate = text.trim();
  if (candidate.startsWith("```")) {
    candidate = candidate.replace(/^```[^\n]*\n?/, "");
    if (candidate.endsWith("```")) candidate = candidate.slice(0, -3).trim();
  }
  return candidate;
}

function parseDelimitedManifest(text: string): Record<string, unknown> {
  const candidate = stripManifestFence(text);
  const files: { path: string; content: string }[] = [];
  const spans: { start: number; end: number }[] = [];
  let searchFrom = 0;
  while (searchFrom < candidate.length) {
    const open = candidate.indexOf("<<<FILE:", searchFrom);
    if (open < 0) break;
    const closeHeader = candidate.indexOf(">>>", open + "<<<FILE:".length);
    if (closeHeader < 0) {
      const path = candidate.slice(open + "<<<FILE:".length).split("\n")[0]?.trim() ?? "";
      throw new Error(
        `Fix: unclosed <<<FILE: ${path}>>> block in delimited manifest. Close every <<<FILE: path>>> block with <<<END_FILE>>>.`,
      );
    }
    const path = candidate.slice(open + "<<<FILE:".length, closeHeader).trim();
    let contentStart = closeHeader + 3;
    if (candidate[contentStart] === "\n") contentStart += 1;
    const endMarker = candidate.indexOf("<<<END_FILE>>>", contentStart);
    if (endMarker < 0) {
      throw new Error(
        `Fix: unclosed <<<FILE: ${path}>>> block in delimited manifest. Close every <<<FILE: path>>> block with <<<END_FILE>>>.`,
      );
    }
    files.push({ path, content: candidate.slice(contentStart, endMarker) });
    const blockEnd = endMarker + "<<<END_FILE>>>".length;
    spans.push({ start: open, end: blockEnd });
    searchFrom = blockEnd;
  }
  let preamble = "";
  let cursor = 0;
  for (const span of spans) {
    preamble += candidate.slice(cursor, span.start);
    cursor = span.end;
  }
  preamble += candidate.slice(cursor);
  let summary: string | undefined;
  let testCommand: string | undefined;
  let dockerfilePath: string | undefined;
  for (const line of preamble.split("\n")) {
    const match = /^(SUMMARY|TEST_COMMAND|DOCKERFILE_PATH):\s*(.*)$/i.exec(line.trim());
    if (match === null) continue;
    const key = match[1]?.toUpperCase();
    const value = match[2] ?? "";
    if (key === "SUMMARY") summary = value;
    if (key === "TEST_COMMAND") testCommand = value;
    if (key === "DOCKERFILE_PATH") dockerfilePath = value;
  }
  return {
    files,
    ...(summary === undefined ? {} : { summary }),
    ...(testCommand === undefined ? {} : { testCommand }),
    ...(dockerfilePath === undefined ? {} : { dockerfilePath }),
  };
}

export function extractCompletedDelimitedFiles(text: string): {
  readonly files: readonly { readonly path: string; readonly content: string }[];
  readonly unclosedPath?: string;
} {
  const candidate = stripManifestFence(text);
  const files: { path: string; content: string }[] = [];
  let unclosedPath: string | undefined;
  let searchFrom = 0;
  while (searchFrom < candidate.length) {
    const open = candidate.indexOf("<<<FILE:", searchFrom);
    if (open < 0) break;
    const closeHeader = candidate.indexOf(">>>", open + "<<<FILE:".length);
    if (closeHeader < 0) {
      unclosedPath = candidate.slice(open + "<<<FILE:".length).split("\n")[0]?.trim() || undefined;
      break;
    }
    const path = candidate.slice(open + "<<<FILE:".length, closeHeader).trim();
    let contentStart = closeHeader + 3;
    if (candidate[contentStart] === "\n") contentStart += 1;
    const endMarker = candidate.indexOf("<<<END_FILE>>>", contentStart);
    if (endMarker < 0) {
      unclosedPath = path || undefined;
      break;
    }
    if (path !== "" && safeRelativePath(path) && secretProblem(path, candidate.slice(contentStart, endMarker)) === undefined) {
      files.push({ path, content: candidate.slice(contentStart, endMarker) });
    }
    searchFrom = endMarker + "<<<END_FILE>>>".length;
  }
  return {
    files,
    ...(unclosedPath === undefined ? {} : { unclosedPath }),
  };
}

function repairMergedCopyToken(token: string): readonly [string, string] | undefined {
  if (token === "..") return [".", "."];
  const mergedDest = /^(.*?)\.\/(.*)$/.exec(token);
  if (mergedDest !== null) {
    const src = mergedDest[1] ?? "";
    const dest = mergedDest[2] ?? "";
    if (src !== "" && !src.endsWith(".")) return dest === "" ? [src, "./"] : [src, `./${dest}`];
  }
  if (token.endsWith(".") && !token.endsWith("..") && token.length > 1) {
    const src = token.slice(0, -1);
    if (src !== "" && !src.endsWith(".")) return [src, "."];
  }
  return undefined;
}

function normalizeCopyAddLine(line: string): string {
  const match = /^(\s*)(COPY|ADD)(.*)$/i.exec(line);
  if (match === null) return line;
  const indent = match[1] ?? "";
  const keyword = match[2] ?? "COPY";
  const rest = (match[3] ?? "").trim();
  if (rest === "") return line;
  const tokens = rest.split(/\s+/);
  const flags: string[] = [];
  while (tokens[0] !== undefined && tokens[0].startsWith("--")) {
    const flag = tokens.shift();
    if (flag !== undefined) flags.push(flag);
  }
  if (tokens[0] !== undefined && tokens[0].startsWith("[")) return line;
  if (tokens.length !== 1 || tokens[0] === undefined) return line;
  const repaired = repairMergedCopyToken(tokens[0]);
  if (repaired === undefined) return line;
  return `${indent}${keyword} ${[...flags, ...repaired].join(" ")}`;
}

export function normalizeDockerfileCopyLines(content: string): string {
  const newline = content.includes("\r\n") ? "\r\n" : "\n";
  const endsWithNewline = content.endsWith("\n");
  const lines = content.replaceAll("\r\n", "\n").split("\n");
  if (endsWithNewline && lines.at(-1) === "") lines.pop();
  const repaired = lines.map((line) => normalizeCopyAddLine(line)).join(newline);
  return endsWithNewline ? `${repaired}${newline}` : repaired;
}

function finishManifest(extracted: unknown): FileManifest {
  const parsed = manifestSchema.safeParse(trimLongSummary(extracted));
  if (!parsed.success) {
    throw new Error(`Fix: the model reply did not match the file manifest schema. ${schemaIssues(parsed.error)}`);
  }
  for (const file of parsed.data.files) {
    if (!safeRelativePath(file.path)) throw new Error(`Fix: refused to write ${file.path}.`);
    const secret = secretProblem(file.path, file.content);
    if (secret !== undefined) throw new Error(secret);
  }
  const dockerfilePath = normalizeDockerfilePath(parsed.data.dockerfilePath, parsed.data.files);
  if (!safeRelativePath(dockerfilePath)) throw new Error("Fix: dockerfilePath must be a relative path.");
  if (!allowedTestCommand(parsed.data.testCommand)) throw new Error("Fix: testCommand must be a local node, npm, or pnpm test command.");
  const files = parsed.data.files.map((file) =>
    file.path === dockerfilePath ? { ...file, content: normalizeDockerfileCopyLines(file.content) } : file,
  );
  return { ...parsed.data, files, dockerfilePath };
}

export function parseManifest(text: string): FileManifest {
  const normalized = text.replaceAll("\r\n", "\n");
  if (normalized.includes("<<<FILE:")) return finishManifest(parseDelimitedManifest(normalized));
  let extracted: unknown;
  try {
    extracted = extractJsonObject(text);
  } catch (error) {
    const detail = error instanceof Error ? error.message : "invalid JSON";
    throw new Error(`Fix: the model reply was not valid JSON. ${detail}`);
  }
  return finishManifest(extracted);
}

function allowedTestCommand(command: string): boolean {
  if (/[;&|`$<>]/.test(command)) return false;
  return /^(?:node|npm|pnpm)\b/.test(command.trim());
}

function listCheckoutFiles(root: string, limit = 200): string[] {
  const files: string[] = [];
  const stack = [root];
  while (stack.length > 0 && files.length < limit) {
    const dir = stack.pop();
    if (dir === undefined) continue;
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === ".git" || entry.name === "dist" || entry.name === ".next") continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(path);
        continue;
      }
      files.push(relative(root, path).replaceAll("\\", "/"));
    }
  }
  files.sort();
  return files;
}

function listAllCheckoutFiles(root: string): string[] {
  const files: string[] = [];
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop();
    if (dir === undefined) continue;
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === ".git" || entry.name === "dist" || entry.name === ".next") continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(path);
        continue;
      }
      files.push(relative(root, path).replaceAll("\\", "/"));
    }
  }
  files.sort();
  return files;
}

function snippetExcluded(file: string): boolean {
  return file === "scripts/trio-product-gate.mjs" || file.startsWith(".trio-delivery/") || file.startsWith(".github/");
}

function snippetEligible(file: string): boolean {
  if (snippetExcluded(file)) return false;
  if (file === "Dockerfile" || file.endsWith("/Dockerfile") || file === "trio.config.yaml") return true;
  return /\.(?:js|ts|tsx|mjs|cjs|html|css|json|md)$/i.test(file);
}

function inspectTestFile(file: string): boolean {
  return /(?:^|\/)tests?\//.test(file) || /\.test\./i.test(file);
}

function snippetRank(file: string): number {
  if (file === "package.json") return 0;
  if (file === "Dockerfile" || file.endsWith("/Dockerfile")) return 1;
  if (!inspectTestFile(file) && /\.(?:js|ts|tsx|mjs|cjs|html|css)$/i.test(file)) return 2;
  if (inspectTestFile(file)) return 3;
  return 4;
}

export function inspectCheckout(root: string): string {
  const files = listCheckoutFiles(root);
  const ordered = files
    .filter((file) => snippetEligible(file))
    .sort((left, right) => snippetRank(left) - snippetRank(right) || left.localeCompare(right));
  const snippets: string[] = [];
  let used = 0;
  for (const name of ordered) {
    if (snippets.length >= INSPECT_MAX_FILES || used >= INSPECT_TOTAL_CAP) break;
    const path = join(root, name);
    if (!existsSync(path)) continue;
    const body = readFileSync(path, "utf8").slice(0, Math.min(INSPECT_FILE_CAP, INSPECT_TOTAL_CAP - used));
    snippets.push(`## ${name}\n${body}`);
    used += body.length;
  }
  return [`Files:\n${files.join("\n") || "(empty)"}`, ...snippets].join("\n\n");
}

export function generationContext(root: string): string {
  const extras: string[] = [];
  const pkg = readPackageJson(root);
  if (pkg !== undefined) {
    extras.push(
      `Target package.json:\n${JSON.stringify(
        {
          scripts: pkg.scripts ?? {},
          dependencies: pkg.dependencies ?? {},
          devDependencies: pkg.devDependencies ?? {},
          packageManager: pkg.packageManager ?? "",
        },
        null,
        2,
      )}`,
    );
  }
  const sample = listCheckoutFiles(root, Number.POSITIVE_INFINITY).find((file) => /(?:^|\/)tests\/.+\.test\.js$/i.test(file));
  if (sample !== undefined) {
    extras.push(`Existing test sample ${sample}:\n${readFileSync(join(root, sample), "utf8").slice(0, INSPECT_FILE_CAP)}`);
  }
  return [inspectCheckout(root), ...extras].join("\n\n");
}

function dockerfileValid(root: string, dockerfilePath: string): boolean {
  if (deployableApps(root).length > 0) return monorepoDockerfileProblems(root, productDockerfileProblems).length === 0;
  return productDockerfileProblems(root, dockerfilePath).length === 0;
}

function productDockerProblems(root: string, dockerfilePath: string): string[] {
  if (deployableApps(root).length > 0) return monorepoDockerfileProblems(root, productDockerfileProblems);
  return productDockerfileProblems(root, dockerfilePath);
}

export function isAutomatedTestPath(file: string): boolean {
  const normalized = file.replaceAll("\\", "/");
  const base = normalized.split("/").at(-1) ?? normalized;
  if (/^test\.(?:js|mjs|ts)$/i.test(base)) return true;
  if (/\.(?:test|spec)\./i.test(base)) return true;
  return /(?:^|\/)tests?\//.test(normalized);
}

function scriptTestFiles(root: string): string[] {
  const pkgPath = join(root, "package.json");
  if (!existsSync(pkgPath)) return [];
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { scripts?: { test?: unknown } };
    const script = typeof pkg.scripts?.test === "string" ? pkg.scripts.test : "";
    return [...script.matchAll(/(?:^|[\s"'=])((?:\.\/)?[\w./-]+\.(?:js|mjs|cjs|ts|tsx))/g)].map((match) =>
      (match[1] ?? "").replace(/^\.\//, ""),
    );
  } catch {
    return [];
  }
}

export function checkoutHasAutomatedTests(root: string, files: readonly string[] = []): boolean {
  if (files.some((file) => isAutomatedTestPath(file))) return true;
  if (existsSync(join(root, "tests")) || existsSync(join(root, "test"))) return true;
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop();
    if (dir === undefined) continue;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === ".git" || entry.name === "dist") continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(path);
        continue;
      }
      const rel = relative(root, path).replaceAll("\\", "/");
      if (isAutomatedTestPath(rel)) return true;
    }
  }
  return scriptTestFiles(root).some((file) => file !== "" && existsSync(join(root, file)));
}

function declaredDependencyNames(pkg: { dependencies?: unknown; devDependencies?: unknown }): string[] {
  const names = (value: unknown): string[] =>
    value !== null && typeof value === "object" ? Object.keys(value as Record<string, unknown>) : [];
  return [...names(pkg.dependencies), ...names(pkg.devDependencies)];
}

function declaredDependencyCount(pkg: { dependencies?: unknown; devDependencies?: unknown }): number {
  return declaredDependencyNames(pkg).length;
}

function keepPartialProductWork(root: string): boolean {
  const git = (args: readonly string[]): { ok: boolean; out: string } => {
    const ran = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });
    return { ok: ran.status === 0, out: String(ran.stdout ?? "").trim() };
  };
  if (!git(["rev-parse", "--is-inside-work-tree"]).ok) return false;
  const branch = git(["rev-parse", "--abbrev-ref", "HEAD"]).out;
  if (branch === "" || branch === "HEAD" || branch === "main" || branch === "master") return false;
  ensureNodeModulesIgnored(root);
  git(["add", "-A"]);
  const staged = git(["diff", "--cached", "--name-only"]).out.split("\n").map((line) => line.trim()).filter((line) => line !== "");
  if (!staged.some((path) => !isDeliveryMetadataPath(path))) {
    git(["reset", "-q"]);
    return false;
  }
  const committed = spawnSync(
    "git",
    ["-C", root, "-c", "user.name=Trio Engineer", "-c", "user.email=trio@localhost", "commit", "-q", "-m", "Save partial builder work for the next attempt"],
    { encoding: "utf8" },
  );
  if (committed.status !== 0) return false;
  git(["checkout", "-q", "-f", "main"]);
  git(["clean", "-q", "-fd"]);
  return true;
}

function isDefaultBranch(root: string): boolean {
  const ran = spawnSync("git", ["-C", root, "rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8" });
  if (ran.status !== 0) return true;
  const branch = String(ran.stdout ?? "").trim();
  return branch === "" || branch === "HEAD" || branch === "main" || branch === "master";
}

function bytesEqual(left: Uint8Array | undefined, right: Uint8Array | undefined): boolean {
  if (left === undefined || right === undefined) return left === right;
  return Buffer.compare(left, right) === 0;
}

export function restoreBaseline(root: string, before: ReadonlyMap<string, Uint8Array>): void {
  const after = checkoutFileSnapshot(root);
  for (const [path, content] of after) {
    if (path.startsWith(".trio-delivery/")) continue;
    const prev = before.get(path);
    if (prev === undefined) {
      const full = join(root, path);
      if (existsSync(full)) unlinkSync(full);
    } else if (!bytesEqual(prev, content)) {
      const full = join(root, path);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, prev);
    }
  }
  for (const [path, content] of before) {
    if (path.startsWith(".trio-delivery/")) continue;
    if (!after.has(path)) {
      const full = join(root, path);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content);
    }
  }
}

function resetFailedCheckoutToMain(root: string): void {
  const git = (args: readonly string[]): boolean =>
    spawnSync("git", ["-C", root, ...args], { encoding: "utf8" }).status === 0;
  if (!git(["rev-parse", "--is-inside-work-tree"])) return;
  git(["reset", "-q", "--hard", "HEAD"]);
  git(["clean", "-q", "-fd"]);
  if (!git(["rev-parse", "--verify", "--quiet", "refs/heads/main"])) return;
  git(["checkout", "-q", "-f", "main"]);
  git(["reset", "-q", "--hard", "main"]);
  git(["clean", "-q", "-fd"]);
}

function restoreStagedBuildArtefactDeletions(root: string): void {
  const deleted = spawnSync("git", ["-C", root, "diff", "--cached", "--name-only", "--diff-filter=D"], { encoding: "utf8" });
  if (deleted.status !== 0) return;
  const artefacts = String(deleted.stdout ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter((rel) => /\.tsbuildinfo$/i.test(rel) || /(?:^|\/)\.next\//.test(rel));
  if (artefacts.length === 0) return;
  spawnSync("git", ["-C", root, "reset", "-q", "HEAD", "--", ...artefacts], { encoding: "utf8" });
  spawnSync("git", ["-C", root, "checkout", "-q", "HEAD", "--", ...artefacts], { encoding: "utf8" });
}

export function untrackLegacyBuildArtefacts(root: string): string[] {
  const listed = spawnSync("git", ["-C", root, "ls-files", "--cached"], { encoding: "utf8" });
  if (listed.status !== 0) return [];
  ensureNodeModulesIgnored(root);
  const artefacts = String(listed.stdout ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter((rel) => /\.tsbuildinfo$/i.test(rel) || /(?:^|\/)\.next\//.test(rel));
  if (artefacts.length > 0) {
    spawnSync("git", ["-C", root, "rm", "-r", "-q", "--cached", "--ignore-unmatch", "--", ...artefacts], { encoding: "utf8" });
  }
  return artefacts;
}

export function ensureNodeModulesIgnored(root: string): void {
  const path = join(root, ".gitignore");
  const existing = existsSync(path) ? readFileSync(path, "utf8") : "";
  const lines = existing.split("\n").map((line) => line.trim());
  const missing: string[] = [];
  if (!lines.some((line) => /^\/?node_modules\/?$/.test(line))) missing.push("node_modules");
  if (!lines.some((line) => /^\/?\.next\/?$/.test(line))) missing.push(".next/");
  if (!lines.some((line) => /^(?:\*\*|\*)?\/?\*\.tsbuildinfo$/.test(line))) missing.push("*.tsbuildinfo");
  if (missing.length === 0) return;
  const prefix = existing === "" || existing.endsWith("\n") ? existing : `${existing}\n`;
  writeFileSync(path, `${prefix}${missing.join("\n")}\n`);
}

function readPackageJson(root: string): {
  scripts?: Record<string, unknown>;
  dependencies?: unknown;
  devDependencies?: unknown;
  packageManager?: unknown;
} | undefined {
  const pkgPath = join(root, "package.json");
  if (!existsSync(pkgPath)) return undefined;
  try {
    return JSON.parse(readFileSync(pkgPath, "utf8")) as {
      scripts?: Record<string, unknown>;
      dependencies?: unknown;
      devDependencies?: unknown;
      packageManager?: unknown;
    };
  } catch {
    return undefined;
  }
}

function packageJsonNeedsInstall(root: string): boolean {
  const pkg = readPackageJson(root);
  if (pkg === undefined) return false;
  if (declaredDependencyCount(pkg) === 0) return false;
  const modules = join(root, "node_modules");
  if (!existsSync(modules)) return true;
  if (declaredDependencyNames(pkg).some((name) => !existsSync(join(modules, name)))) return true;
  return statSync(join(root, "package.json")).mtimeMs > statSync(modules).mtimeMs;
}

function childEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = productCheckEnv({ ...process.env });
  delete env.NODE_ENV;
  delete env.NODE_PATH;
  return env;
}

function commandAvailable(bin: string): boolean {
  const result = spawnSync(bin, ["--version"], { encoding: "utf8", timeout: 10_000, env: childEnv() });
  return result.status === 0;
}

function repoUsesPnpm(root: string): boolean {
  if (existsSync(join(root, "pnpm-workspace.yaml")) || existsSync(join(root, "pnpm-lock.yaml"))) return true;
  const manager = readPackageJson(root)?.packageManager;
  return typeof manager === "string" && manager.startsWith("pnpm");
}

function packageManagerBin(root: string): "pnpm" | "npm" {
  return repoUsesPnpm(root) && commandAvailable("pnpm") ? "pnpm" : "npm";
}

function dropStrayNpmLock(root: string, originallyPresent: boolean): void {
  if (originallyPresent || !repoUsesPnpm(root)) return;
  const lock = join(root, "package-lock.json");
  if (existsSync(lock)) unlinkSync(lock);
}

function resolvesInside(root: string, entry: string): boolean {
  try {
    const resolved = realpathSync(entry);
    const base = realpathSync(root);
    return resolved === base || resolved.startsWith(base + "/");
  } catch {
    return false;
  }
}

function removeExternalModuleSymlinks(root: string): void {
  const modules = join(root, "node_modules");
  if (!existsSync(modules)) return;
  const removeIfExternal = (entry: string): void => {
    try {
      if (!lstatSync(entry).isSymbolicLink() || resolvesInside(root, entry)) return;
      unlinkSync(entry);
    } catch {
      return;
    }
  };
  for (const name of readdirSync(modules)) {
    const entry = join(modules, name);
    let stat;
    try {
      stat = lstatSync(entry);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink()) {
      removeIfExternal(entry);
      continue;
    }
    if (!name.startsWith("@") || !stat.isDirectory()) continue;
    for (const child of readdirSync(entry)) removeIfExternal(join(entry, child));
  }
}

function installDependencies(root: string): { ok: boolean; out: string } {
  removeExternalModuleSymlinks(root);
  const hadNpmLock = existsSync(join(root, "package-lock.json"));
  const bin = packageManagerBin(root);
  const args = bin === "pnpm" ? ["install", "--prod=false"] : ["install", "--include=dev", "--no-audit", "--no-fund"];
  const result = spawnSync(bin, args, {
    cwd: root,
    encoding: "utf8",
    timeout: 120_000,
    env: { ...childEnv(), NODE_ENV: "development" },
  });
  dropStrayNpmLock(root, hadNpmLock);
  if (result.status === 0) linkPortalBrowserCheckers(root);
  const out = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
  return { ok: result.status === 0, out: out === "" ? `exit ${result.status ?? "missing"}` : out };
}

export function repairExternalBinSymlinks(root: string): number {
  const modules = join(root, "node_modules");
  if (!existsSync(modules)) return 0;
  const normalizedRoot = root.replace(/\/$/, "") + "/";
  let repaired = 0;
  const visit = (dir: string): void => {
    let names: string[] = [];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      const entry = join(dir, name);
      let stat;
      try {
        stat = lstatSync(entry);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink()) {
        let target = "";
        try {
          target = readlinkSync(entry);
        } catch {
          continue;
        }
        const absolute = target.startsWith("/") ? target : join(dir, target);
        if (!absolute.startsWith("/") || absolute.startsWith(normalizedRoot) || absolute === root.replace(/\/$/, "")) continue;
        const marker = "/node_modules/";
        const idx = absolute.indexOf(marker);
        if (idx < 0) continue;
        const suffix = absolute.slice(idx + marker.length);
        const local = join(modules, suffix);
        if (local === entry || !existsSync(local)) continue;
        let link = relative(dir, local);
        if (link === "") continue;
        if (!link.startsWith(".")) link = `./${link}`;
        try {
          unlinkSync(entry);
          symlinkSync(link, entry);
          repaired += 1;
        } catch {
          continue;
        }
        continue;
      }
      if (stat.isDirectory()) visit(entry);
    }
  };
  visit(modules);
  return repaired;
}

function runBuildIfPresent(root: string): { ok: boolean; out: string } {
  repairExternalBinSymlinks(root);
  const build = readPackageJson(root)?.scripts?.build;
  if (typeof build !== "string" || build.trim() === "") return { ok: true, out: "" };
  const bin = packageManagerBin(root);
  const result = spawnSync(bin, ["run", "build"], {
    cwd: root,
    encoding: "utf8",
    timeout: 180_000,
    env: childEnv(),
  });
  const out = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
  return { ok: result.status === 0, out: out === "" ? `exit ${result.status ?? "missing"}` : out };
}

function expandGlobArgs(root: string, args: readonly string[]): { ok: true; args: string[] } | { ok: false; out: string } {
  const expanded: string[] = [];
  for (const arg of args) {
    if (!arg.includes("*")) {
      expanded.push(arg);
      continue;
    }
    const matches = globSync(arg, {
      cwd: root,
      exclude: ["**/node_modules/**", "**/.git/**", "**/dist/**"],
    })
      .map((file) => file.replaceAll("\\", "/"))
      .filter((file) => {
        const path = join(root, file);
        return existsSync(path) && statSync(path).isFile();
      })
      .sort();
    if (matches.length === 0) return { ok: false, out: `Fix: no files matched ${arg}` };
    expanded.push(...matches);
  }
  return { ok: true, args: expanded };
}

export function runTests(root: string, command: string, timeoutOverride?: number, extraEnv?: Readonly<Record<string, string>>): { ok: boolean; out: string } {
  ensureNodeModulesIgnored(root);
  if (packageJsonNeedsInstall(root)) {
    const installed = installDependencies(root);
    if (!installed.ok) return { ok: false, out: `Fix: dependency install failed.\n${installed.out}` };
  } else {
    dropStrayNpmLock(root, existsSync(join(root, "package-lock.json")));
  }
  const built = runBuildIfPresent(root);
  if (!built.ok) return { ok: false, out: `Fix: build failed.\n${built.out}` };
  const parts = command.trim().split(/\s+/);
  const bin = parts[0];
  if (bin === undefined) return { ok: false, out: "Fix: testCommand is empty." };
  const expanded = expandGlobArgs(root, parts.slice(1));
  if (!expanded.ok) return expanded;
  const timeoutMs = timeoutOverride ?? (command.trim() === "npm run gate" ? 300_000 : TEST_RUN_TIMEOUT_MS);
  const grouped = process.platform !== "win32";
  const result = grouped
    ? spawnSync("setsid", [bin, ...expanded.args], {
        cwd: root,
        encoding: "utf8",
        timeout: timeoutMs,
        env: extraEnv === undefined ? childEnv() : { ...childEnv(), ...extraEnv },
      })
    : spawnSync(bin, expanded.args, {
        cwd: root,
        encoding: "utf8",
        timeout: timeoutMs,
        env: extraEnv === undefined ? childEnv() : { ...childEnv(), ...extraEnv },
      });
  const timedOut = (result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
  if (grouped && result.pid !== undefined) killProcessGroup(result.pid);
  const out = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
  if (timedOut) {
    const diagnostic = `TEST_TIMEOUT: the test command was killed after ${Math.round(timeoutMs / 1000)} seconds without exiting. A leaked child server process, such as next-server left behind by npx next start, can keep node --test alive after its assertions pass.`;
    return { ok: false, out: out === "" ? diagnostic : `${out}\n${diagnostic}` };
  }
  return { ok: result.status === 0, out: out === "" ? `exit ${result.status ?? "missing"}` : out };
}

export const TEST_RUN_TIMEOUT_MS = 120_000;

function killProcessGroup(pid: number): void {
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    return;
  }
}

function checkWrittenJavaScript(
  root: string,
  files: readonly string[],
): { ok: true } | { ok: false; file: string; out: string } {
  for (const file of [...files].sort()) {
    if (!/\.(?:js|cjs|mjs)$/i.test(file)) continue;
    const path = join(root, file);
    if (!existsSync(path)) continue;
    const result = spawnSync("node", ["--check", file], {
      cwd: root,
      encoding: "utf8",
      timeout: 10_000,
      env: childEnv(),
    });
    if (result.status === 0) continue;
    const out = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
    return { ok: false, file, out: out === "" ? `Fix: ${file} failed node --check.` : out };
  }
  return { ok: true };
}

const PROTECTED_SCAFFOLD_PATHS = new Set([
  "scripts/trio-product-gate.mjs",
  ".github/workflows/trio-gate.yml",
  ".github/workflows/trio-product-gate.yml",
]);

const FRAMEWORK_PACKAGES = ["next", "@nestjs/core"] as const;
const PRESERVED_SCRIPTS = ["build", "start", "test"] as const;
const CONFLICTING_HTTP_FRAMEWORKS = ["express", "fastify", "koa"] as const;
const NODE_BUILTINS = new Set([
  "assert",
  "buffer",
  "child_process",
  "cluster",
  "crypto",
  "dgram",
  "dns",
  "events",
  "fs",
  "http",
  "http2",
  "https",
  "module",
  "net",
  "os",
  "path",
  "perf_hooks",
  "process",
  "querystring",
  "readline",
  "stream",
  "string_decoder",
  "timers",
  "tls",
  "tty",
  "url",
  "util",
  "v8",
  "vm",
  "worker_threads",
  "zlib",
]);

type PackageManifest = {
  scripts?: Record<string, unknown>;
  dependencies?: unknown;
  devDependencies?: unknown;
  packageManager?: unknown;
};

function depNames(value: unknown): string[] {
  return value !== null && typeof value === "object" ? Object.keys(value as Record<string, unknown>) : [];
}

function packageDependencySet(pkg: PackageManifest | undefined): Set<string> {
  if (pkg === undefined) return new Set();
  return new Set([...depNames(pkg.dependencies), ...depNames(pkg.devDependencies)]);
}

function importedPackageName(specifier: string): string | undefined {
  if (specifier === "" || specifier.startsWith(".") || specifier.startsWith("/") || specifier.startsWith("node:")) return undefined;
  if (NODE_BUILTINS.has(specifier)) return undefined;
  if (specifier.startsWith("@")) {
    const parts = specifier.split("/");
    if (parts.length < 2 || parts[0] === "" || parts[1] === "") return undefined;
    return `${parts[0]}/${parts[1]}`;
  }
  return specifier.split("/")[0];
}

const NODE_BUILTIN_MODULES = new Set([
  "_http_agent",
  "_http_client",
  "_http_common",
  "_http_incoming",
  "_http_outgoing",
  "_http_server",
  "_stream_duplex",
  "_stream_passthrough",
  "_stream_readable",
  "_stream_transform",
  "_stream_wrap",
  "_stream_writable",
  "_tls_common",
  "_tls_wrap",
  "assert",
  "assert/strict",
  "async_hooks",
  "buffer",
  "child_process",
  "cluster",
  "console",
  "constants",
  "crypto",
  "dgram",
  "diagnostics_channel",
  "dns",
  "dns/promises",
  "domain",
  "events",
  "fs",
  "fs/promises",
  "http",
  "http2",
  "https",
  "inspector",
  "inspector/promises",
  "module",
  "net",
  "node:_http_agent",
  "node:_http_client",
  "node:_http_common",
  "node:_http_incoming",
  "node:_http_outgoing",
  "node:_http_server",
  "node:_stream_duplex",
  "node:_stream_passthrough",
  "node:_stream_readable",
  "node:_stream_transform",
  "node:_stream_wrap",
  "node:_stream_writable",
  "node:_tls_common",
  "node:_tls_wrap",
  "node:assert",
  "node:assert/strict",
  "node:async_hooks",
  "node:buffer",
  "node:child_process",
  "node:cluster",
  "node:console",
  "node:constants",
  "node:crypto",
  "node:dgram",
  "node:diagnostics_channel",
  "node:dns",
  "node:dns/promises",
  "node:domain",
  "node:events",
  "node:fs",
  "node:fs/promises",
  "node:http",
  "node:http2",
  "node:https",
  "node:inspector",
  "node:inspector/promises",
  "node:module",
  "node:net",
  "node:os",
  "node:path",
  "node:path/posix",
  "node:path/win32",
  "node:perf_hooks",
  "node:process",
  "node:punycode",
  "node:querystring",
  "node:readline",
  "node:readline/promises",
  "node:repl",
  "node:sea",
  "node:sqlite",
  "node:stream",
  "node:stream/consumers",
  "node:stream/promises",
  "node:stream/web",
  "node:string_decoder",
  "node:sys",
  "node:test",
  "node:test/reporters",
  "node:timers",
  "node:timers/promises",
  "node:tls",
  "node:trace_events",
  "node:tty",
  "node:url",
  "node:util",
  "node:util/types",
  "node:v8",
  "node:vm",
  "node:wasi",
  "node:worker_threads",
  "node:zlib",
  "os",
  "path",
  "path/posix",
  "path/win32",
  "perf_hooks",
  "process",
  "punycode",
  "querystring",
  "readline",
  "readline/promises",
  "repl",
  "sea",
  "sqlite",
  "stream",
  "stream/consumers",
  "stream/promises",
  "stream/web",
  "string_decoder",
  "sys",
  "test",
  "test/reporters",
  "timers",
  "timers/promises",
  "tls",
  "trace_events",
  "tty",
  "url",
  "util",
  "util/types",
  "v8",
  "vm",
  "wasi",
  "worker_threads",
  "zlib",
]);

function importedSpecifiers(content: string): string[] {
  const found = new Set<string>();
  for (const match of content.matchAll(/(?:require\(|from\s+|import\s*\()\s*['"]([^'"]+)['"]/g)) {
    found.add(match[1] ?? "");
  }
  for (const match of content.matchAll(/import\s+['"]([^'"]+)['"]/g)) {
    found.add(match[1] ?? "");
  }
  return [...found];
}

function nonexistentBuiltinImports(content: string): string[] {
  return importedSpecifiers(content).filter((specifier) => {
    if (!specifier.startsWith("node:")) return false;
    const name = specifier.slice("node:".length);
    return !NODE_BUILTIN_MODULES.has(name) && !NODE_BUILTIN_MODULES.has(name.split("/")[0] ?? name);
  });
}

function importedPackages(content: string): string[] {
  const found = new Set<string>();
  for (const match of content.matchAll(/(?:require\(|from\s+|import\s*\()\s*['"]([^'"]+)['"]/g)) {
    const name = importedPackageName(match[1] ?? "");
    if (name !== undefined) found.add(name);
  }
  for (const match of content.matchAll(/import\s+['"]([^'"]+)['"]/g)) {
    const name = importedPackageName(match[1] ?? "");
    if (name !== undefined) found.add(name);
  }
  return [...found];
}

function parsePackageContent(content: string): PackageManifest | undefined {
  try {
    const parsed = JSON.parse(content) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    return parsed as PackageManifest;
  } catch {
    return undefined;
  }
}

export function scaffoldManifestProblems(
  root: string,
  files: readonly { readonly path: string; readonly content: string }[],
  originalPackage: PackageManifest | undefined = readPackageJson(root),
): string[] {
  const problems: string[] = [];
  const rewritten = files.find((file) => file.path === "package.json");
  const nextPackage = rewritten === undefined ? originalPackage : parsePackageContent(rewritten.content) ?? originalPackage;
  const installed = new Set(packageDependencySet(nextPackage));
  for (const dir of ["apps", "packages"]) {
    const base = join(root, dir);
    if (!existsSync(base)) continue;
    for (const entry of readdirSync(base, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      for (const dep of packageDependencySet(readPackageJson(join(base, entry.name)))) installed.add(dep);
    }
  }
  const originalDeps = packageDependencySet(originalPackage);
  for (const file of files) {
    const path = file.path.replaceAll("\\", "/");
    if (PROTECTED_SCAFFOLD_PATHS.has(path)) {
      problems.push(
        `Fix: refused to write ${path}. Restore and preserve the original Trio gate file. Do not overwrite scripts/trio-product-gate.mjs or .github/workflows/trio-gate.yml.`,
      );
    }
  }
  if (rewritten !== undefined && originalPackage !== undefined) {
    const nextDeps = packageDependencySet(parsePackageContent(rewritten.content));
    for (const framework of FRAMEWORK_PACKAGES) {
      if (originalDeps.has(framework) && !nextDeps.has(framework)) {
        problems.push(
          `Fix: keep the existing framework and package.json scripts intact. Do not remove ${framework} or replace it with another server.`,
        );
      }
    }
    const nextScripts =
      parsePackageContent(rewritten.content)?.scripts !== undefined &&
      typeof parsePackageContent(rewritten.content)?.scripts === "object"
        ? (parsePackageContent(rewritten.content)?.scripts as Record<string, unknown>)
        : {};
    const originalScripts =
      originalPackage.scripts !== undefined && typeof originalPackage.scripts === "object" ? originalPackage.scripts : {};
    const frameworkRepo = FRAMEWORK_PACKAGES.some((framework) => originalDeps.has(framework));
    for (const script of PRESERVED_SCRIPTS) {
      const originalScript = originalScripts[script];
      if (typeof originalScript !== "string" || originalScript.trim() === "") continue;
      const nextScript = nextScripts[script];
      if (typeof nextScript !== "string" || nextScript.trim() === "") {
        problems.push(
          `Fix: keep the existing framework and package.json scripts intact. Preserve the ${script} script in package.json.`,
        );
        continue;
      }
      if (frameworkRepo && nextScript.trim() !== originalScript.trim()) {
        problems.push(
          `Fix: keep the original scripts.build, scripts.start, and scripts.test values unchanged in package.json. The ${script} script must stay "${originalScript.trim()}".`,
        );
      }
    }
    if (frameworkRepo) {
      for (const server of CONFLICTING_HTTP_FRAMEWORKS) {
        if (nextDeps.has(server) && !originalDeps.has(server)) {
          problems.push(
            `Fix: do not add ${server} to package.json. Keep the existing framework and the original scripts.build, scripts.start, and scripts.test values unchanged.`,
          );
        }
      }
    }
  }
  for (const file of files) {
    for (const specifier of nonexistentBuiltinImports(file.content)) {
      problems.push(
        `Fix: ${file.path} imports non-existent built-in module ${specifier}. Use global fetch (no import needed), node:test, and node:assert/strict.`,
      );
    }
  }
  for (const file of files) {
    if (!isAutomatedTestPath(file.path)) continue;
    for (const name of importedPackages(file.content)) {
      if (installed.has(name)) continue;
      problems.push(
        `Fix: ${file.path} imports uninstalled package ${name}. Write tests with node:test, node:assert/strict, and built-in fetch. Do not import uninstalled packages such as supertest.`,
      );
    }
  }
  if (originalDeps.has("next") || installed.has("next")) {
    problems.push(...parallelPageRouteProblems(root, files));
    problems.push(...appRouterDocumentProblems(root, files));
  }
  return problems;
}

const APP_ROUTER_LEAF = /^(page|route)\.(?:ts|tsx|js|jsx)$/;

function appRouterEntry(path: string): { readonly dir: string; readonly kind: "page" | "route"; readonly path: string } | undefined {
  const normalized = path.replaceAll("\\", "/");
  const slash = normalized.lastIndexOf("/");
  if (slash <= 0) return undefined;
  const leaf = normalized.slice(slash + 1);
  const kind = APP_ROUTER_LEAF.exec(leaf)?.[1];
  if (kind !== "page" && kind !== "route") return undefined;
  const dir = normalized.slice(0, slash);
  if (dir !== "app" && !dir.startsWith("app/") && dir !== "src/app" && !dir.startsWith("src/app/")) return undefined;
  return { dir, kind, path: normalized };
}

function suggestedApiRoute(dir: string): string {
  const prefix = dir === "src/app" || dir.startsWith("src/app/") ? "src/app" : "app";
  const rest = dir === prefix ? "" : dir.slice(prefix.length + 1);
  if (rest === "" || rest === "api" || rest.startsWith("api/")) return `${prefix}/api/route.ts`;
  return `${prefix}/api/${rest}/route.ts`;
}

function parallelPageRouteProblems(
  root: string,
  files: readonly { readonly path: string }[],
): string[] {
  const pages = new Map<string, string>();
  const routes = new Map<string, string>();
  const consider = (path: string): void => {
    const entry = appRouterEntry(path);
    if (entry === undefined) return;
    if (entry.kind === "page") pages.set(entry.dir, entry.path);
    else routes.set(entry.dir, entry.path);
  };
  for (const path of listCheckoutFiles(root, Number.POSITIVE_INFINITY)) consider(path);
  for (const file of files) consider(file.path);
  const problems: string[] = [];
  for (const [dir, page] of [...pages.entries()].sort(([left], [right]) => left.localeCompare(right))) {
    const route = routes.get(dir);
    if (route === undefined) continue;
    const uiPage = `${dir}/page.tsx`;
    problems.push(
      `Fix: ${page} and ${route} cannot both exist in the same Next.js App Router directory. Keep the UI page at ${uiPage} and move any API route handler to ${suggestedApiRoute(dir)}. Never emit app/<dir>/route.ts beside page.tsx.`,
    );
  }
  return problems;
}

const NEXT_DOCUMENT_IMPORT = /(?:from\s+|import\s*\(\s*|require\s*\(\s*|import\s+)['"]next\/document['"]/;
const PAGES_DOCUMENT_OR_APP = /^(?:src\/)?pages\/_(?:document|app)\.[^/]+$/;

function checkoutHasAppRouter(root: string): boolean {
  return existsSync(join(root, "app")) || existsSync(join(root, "src", "app"));
}

function appRouterDocumentProblems(
  root: string,
  files: readonly { readonly path: string; readonly content: string }[],
): string[] {
  if (!checkoutHasAppRouter(root)) return [];
  const problems: string[] = [];
  for (const file of files) {
    const path = file.path.replaceAll("\\", "/");
    if (PAGES_DOCUMENT_OR_APP.test(path)) {
      problems.push(
        `Fix: ${path} is not allowed in a Next.js App Router repository. Do not import next/document or write pages/_document or pages/_app. Keep all pages under app/ and use app/layout.tsx.`,
      );
    }
    if (NEXT_DOCUMENT_IMPORT.test(file.content)) {
      problems.push(
        `Fix: ${path} imports next/document. Remove next/document imports and pages/ files. Keep all pages under app/ and use app/layout.tsx.`,
      );
    }
  }
  return problems;
}

function productDeclaredDependencyNames(root: string): Set<string> {
  const names = new Set<string>();
  const visit = (dir: string): void => {
    const pkg = readPackageJson(dir);
    if (pkg !== undefined) {
      for (const name of declaredDependencyNames(pkg)) names.add(name);
    }
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name === "node_modules" || entry.name === ".git") continue;
      visit(join(dir, entry.name));
    }
  };
  visit(root);
  return names;
}

function linkPortalBrowserCheckers(root: string): void {
  const sourceRoot = "/opt/playwright/node_modules";
  if (!existsSync(join(sourceRoot, "playwright", "package.json"))) return;
  const declared = productDeclaredDependencyNames(root);
  const wantsPlaywright = declared.has("@playwright/test") || declared.has("playwright");
  const wantsAxe = declared.has("@axe-core/playwright") || declared.has("axe-core");
  for (const name of ["@playwright/test", "@axe-core/playwright", "playwright", "playwright-core", "axe-core"]) {
    if ((name === "@playwright/test" || name === "playwright" || name === "playwright-core") && !wantsPlaywright) continue;
    if ((name === "@axe-core/playwright" || name === "axe-core") && !wantsAxe) continue;
    const source = join(sourceRoot, ...name.split("/"));
    const target = join(root, "node_modules", ...name.split("/"));
    if (!existsSync(join(source, "package.json")) || existsSync(target)) continue;
    mkdirSync(dirname(target), { recursive: true });
    cpSync(source, target, { recursive: true, dereference: true });
  }
}

function rememberOriginal(root: string, path: string, originals: Map<string, string | undefined>): void {
  if (originals.has(path)) return;
  const full = join(root, path);
  originals.set(path, existsSync(full) ? readFileSync(full, "utf8") : undefined);
}

function restoreOriginals(root: string, originals: Map<string, string | undefined>): void {
  for (const [path, content] of originals) {
    const full = join(root, path);
    if (content === undefined) {
      if (existsSync(full)) unlinkSync(full);
      continue;
    }
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
}

function restoreProtectedScaffold(
  root: string,
  files: readonly { readonly path: string }[],
  originals: Map<string, string | undefined>,
): void {
  for (const file of files) {
    const path = file.path.replaceAll("\\", "/");
    if (!PROTECTED_SCAFFOLD_PATHS.has(path) && path !== "package.json") continue;
    rememberOriginal(root, path, originals);
    const original = originals.get(path);
    const full = join(root, path);
    if (original === undefined) {
      if (existsSync(full)) unlinkSync(full);
      continue;
    }
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, original);
  }
}

function automatedTestStem(path: string): string | undefined {
  const normalized = path.replaceAll("\\", "/");
  if (!isAutomatedTestPath(normalized)) return undefined;
  return normalized.replace(/\.[^/.]+$/, "");
}

function removeSupersededGeneratedTests(
  root: string,
  files: readonly { readonly path: string }[],
  originals: Map<string, string | undefined>,
  written: Set<string>,
): void {
  const incoming = new Map<string, string>();
  for (const file of files) {
    const path = file.path.replaceAll("\\", "/");
    const stem = automatedTestStem(path);
    if (stem !== undefined) incoming.set(stem, path);
  }
  if (incoming.size === 0) return;
  for (const path of checkoutAutomatedTestPaths(root)) {
    const stem = automatedTestStem(path);
    if (stem === undefined) continue;
    const replacement = incoming.get(stem);
    if (replacement === undefined || replacement === path) continue;
    if (!originals.has(path) || originals.get(path) !== undefined) continue;
    unlinkSync(join(root, path));
    written.delete(path);
  }
}

function writeManifest(root: string, manifest: FileManifest): void {
  for (const file of manifest.files) {
    const path = join(root, file.path);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, file.content.endsWith("\n") ? file.content : `${file.content}\n`);
  }
}

function checkoutHasNext(root: string): boolean {
  const pkg = readPackageJson(root);
  if (pkg === undefined) return false;
  return packageDependencySet(pkg).has("next");
}

function nextjsEngineerGuidance(): string[] {
  return [
    "Keep Next.js intact: preserve package.json, next.config.*, and app/health/route.ts. Never replace Next.js with Express, Fastify, or another server.",
    "Squads may update app/layout.tsx, app/globals.css, and app/page.tsx. When the home page is being built, or app/page.tsx is still the starter landing page or the old Items starter, replace it with the product home page. Add every new page to the shared <nav> in app/layout.tsx, and apply the charter brand colours through the semantic CSS variables in app/globals.css.",
    "Style pages with the semantic CSS variables in app/globals.css (--bg, --surface, --ink, --muted, --brand-primary, --brand-accent, --border, --radius, --shadow) and the shared header, nav, and footer in app/layout.tsx. Import ./globals.css from app/layout.tsx. Reuse the card, badge, button, grid, and hero classes instead of leaving pages unstyled.",
    "Render results, verdicts, and statuses as human-readable cards or badges with plain-language labels (for example Record status: Yes). NEVER dump raw booleans, raw JSON, or bare values such as true, false, or Risk Score: 10 as the result.",
    "Make every visible input, select, textarea, and button at least 44px tall with a font size of at least 16px so phone users can tap and read them.",
    "NEVER run npm run build inside individual test files, because the test runner and product gate already build first and parallel builds race on .next. Bind each Next.js test server to an ephemeral free port: pick one with net.createServer().listen(0), read address().port, close it, then pass that port with -p. NEVER hard-code a port such as 3002, so default parallel npm test (node --test) never collides.",
    'Put "use client"; at line 1 of any component that uses React hooks (useState, useEffect, and similar) or browser event handlers.',
    "Always write App Router files in TypeScript (.ts / .tsx, NEVER .js), for example app/api/.../route.ts and app/.../page.tsx, and use NextResponse from next/server.",
    "Place API route handlers under app/api/.../route.ts. Never collide a page route with a route handler, for example app/lookup/page.tsx plus app/lookup/route.ts.",
    "Keep GET / and GET /health returning HTTP 200.",
    "Define explicit TypeScript interfaces with concrete string/number/boolean fields for API responses and React state. NEVER render an unknown value directly inside JSX; type JSX fields as string or convert with String(...).",
    "Write tests with node:test, node:assert/strict, and built-in fetch. Use Node's built-in global fetch. NEVER import node-fetch or supertest.",
    "For Next.js runtime tests, either test pure TypeScript helper functions exported from lib/*.ts, or boot the app (npm start on an ephemeral port) and hit an HTTP endpoint with built-in fetch. NEVER import a Next.js App Router route.ts or page.tsx directly from plain node --test, because Node cannot resolve or load those files.",
    `For Next.js server tests, reuse one already-built server per test file. Start Next.js directly, NEVER with \`npx next start\`: \`spawn(process.execPath, [join(process.cwd(), "node_modules/next/dist/bin/next"), "start", "-p", String(port)], { detached: true, stdio: "ignore" })\`. Never use \`next dev\`, and never spawn a fresh server inside every individual test(). Allow up to 30 seconds for startup, and always tear the server down in after() or finally with \`try { process.kill(-server.pid, "SIGKILL"); } catch {}\` so node --test exits as soon as the assertions pass.`,
    "Emit ONLY the new or modified application files (keep to 2-4 concise files). NEVER re-emit .github/workflows/*, scripts/*, or unchanged scaffold files.",
    "NEVER use TypeScript any. Use explicit interfaces or unknown with type narrowing.",
    "NEVER import from next/document or create pages/ files in an App Router (app/) repository. Keep all pages under app/ and use app/layout.tsx.",
    'Every App Router app/api/**/route.ts handler that reads runtime or mutable data must export `export const dynamic = "force-dynamic";` so next build does not statically cache GET responses across POST requests.',
    "Keep in-memory fallback state in a typed module-level const array or Map. Never store it on untyped globalThis and never use as any.",
    "Keep files concise and close every <<<FILE:...>>> block with <<<END_FILE>>>.",
  ];
}

function engineerPrompt(input: {
  readonly team: string;
  readonly title: string;
  readonly plan?: string;
  readonly requirements?: string;
  readonly repoContext: string;
  readonly issues: string;
  readonly charter?: string;
  readonly stack: string;
  readonly contracts: string;
  readonly checkout: string;
  readonly repair?: string;
  readonly dependencyRule?: string;
}): string {
  const adapter = resolveStackAdapter(input.stack, input.checkout);
  const shared = [
    "SUMMARY: Ship a lookup HTTP service with tests.\nTEST_COMMAND: npm test\nDOCKERFILE_PATH: Dockerfile\n\n<<<FILE: server.js>>>\nmodule.exports = {};\n<<<END_FILE>>>",
    "You are the Trio Engineer. Return only a plain-text delimited multi-file manifest. Do not wrap file contents in JSON.",
    "Use this format with zero JSON escaping:\nSUMMARY: <1-2 sentences, under 300 characters>\nTEST_COMMAND: npm test\nDOCKERFILE_PATH: Dockerfile\n\n<<<FILE: relative/path>>>\n<raw file contents without JSON escaping>\n<<<END_FILE>>>",
    "Paths are relative. Do not write inside .git or use parent directory segments. Close every <<<END_FILE>>> marker.",
    "Follow Inverse Pyramid: deterministic code, strict schemas, layered automated tests.",
    "Ship a modular runnable app, a Dockerfile with a /health HTTP endpoint, and a local test command.",
    "Keep summary under 300 characters (1-2 sentences) and put all code inside files (at least 1 file).",
    "Keep files concise. Do not regenerate unchanged files like README.md unless asked. Always close every block with <<<END_FILE>>>. Implement real working feature logic matching the brief. Never ship placeholder or dummy logic.",
    "Write ZERO code comments (no `//` or `/* */`) unless a comment contains an external `http://` or `https://` URL for an upstream bug.",
    "NEVER add eslint-disable comments (eslint-disable, eslint-disable-next-line, eslint-disable-line), even when the comment includes a URL. Fix the underlying TypeScript or ESLint issue instead: declare `export async function GET()` with no parameter when the request is unused, remove unused imports, and use explicit interfaces or unknown instead of any.",
    "Write real runtime node:test tests using node:assert/strict and Node's built-in fetch that exercise behaviour: call exported functions, import compiled ../dist/... files, or start the server on an ephemeral port and send HTTP requests. Never write tests that only read source files and check strings.",
    "The HTTP server must answer GET / and GET /health with HTTP 200.",
    "Write valid Dockerfile syntax. Always put a space between COPY source and destination, for example COPY public ./public, never COPY public./public.",
    "Extend the existing repository. Do not delete or overwrite another team's files unless the brief requires an integration edit.",
    "Preserve files from earlier tasks. Discover existing routes, components, and tests, then change only what the brief needs.",
    "Read the target package.json scripts, dependencies, devDependencies, and packageManager before writing files.",
    "When the brief or approved plan names a test file path, write the test at that exact path, including its extension. Otherwise follow the repository's existing tests/*.test.* convention: write plain .test.js tests when the repository uses .test.js, and .test.ts tests when it uses .test.ts. Tests import compiled ../dist/... after build or exercise the running server over HTTP.",
    "Never require('../src/*.ts') or import TypeScript source from a plain Node test.",
    "Never copy packages from devDependencies into dependencies.",
    "Never overwrite scripts/trio-product-gate.mjs or .github/workflows/trio-gate.yml. Keep the existing framework dependencies and package.json build, start, and test scripts intact.",
    ...(input.dependencyRule === undefined || input.dependencyRule === "" ? [] : [input.dependencyRule]),
    "Generated tests may import only packages already listed in package.json dependencies or devDependencies.",
    "Use built-in Node fetch (Node 22+) and never import uninstalled packages such as node-fetch.",
  ];
  const nodeLines =
    adapter.id === "node"
      ? [
          "Place automated tests in tests/ or test/, at the exact test file path named in the brief or approved plan when one is named, otherwise using the repository's existing tests/*.test.* extension, and wire package.json scripts.test to run them.",
          "Use \"node --test\" (or \"npm test\" with \"test\": \"node --test\") rather than shell globs like node tests/*.test.js.",
          "Generated tests must load node:test with CommonJS by default: const { test, describe, before, after } = require(\"node:test\"); const assert = require(\"node:assert/strict\"); Never use ESM import unless package.json explicitly sets \"type\": \"module\". Never use Jest beforeAll, afterAll, test.beforeAll, or test.afterAll.",
          "Generated servers and tests must never hardcode port 3000 or 8080. Bind an ephemeral port with server.listen(0) and read server.address().port, or run node --test with --test-concurrency=1.",
          "Return HTTP 204 for GET /favicon.ico so browsers never log a 404.",
          "For any web app, render a real interactive HTML <form> with <input> and <button> on GET / and include EVERY exact #rrggbb hex colour requested in the issue/mission in the CSS. HTML pages must include html lang=en, a main landmark, labelled controls, and a viewport meta tag with width=device-width and initial-scale=1, and must not overflow horizontally at 390x844.",
          "The Dockerfile must contain FROM, a non-root USER, HEALTHCHECK, and CMD or ENTRYPOINT on the first attempt. The Dockerfile CMD must start the server so it listens on process.env.PORT || 3000 when the container runs. If the server module exports start(), call it when the file is executed directly, for example if (require.main === module) start().",
          "Export start() from server.js, call it ONLY inside if (require.main === module) { start(); }, and in tests call server.closeAllConnections?.(); server.close(); inside after() so node --test exits immediately.",
          "Use CommonJS (require / module.exports) by default. Do not set \"type\": \"module\" in package.json unless the brief explicitly requires ESM. Never mix require inside a package.json that sets \"type\": \"module\".",
          "Prefer zero-dependency Node.js built-ins (node:http, node:test, node:assert) so apps and tests are fast, portable, and self-contained.",
          "When the brief asks for a web app, customer page, UI, colours, or visual design, you MUST ship a real customer-facing HTML + CSS + interactive client-side JS web interface served at GET / (implementing the requested colours, typography, copy, and mobile-first layout) alongside JSON API endpoints and GET /health, and include an automated test asserting GET / returns HTTP 200 HTML with the requested UI elements and GET /health returns HTTP 200.",
          "If GET / serves HTML that references local CSS or JS files such as /style.css or /client.js, the HTTP server MUST serve those static files with the correct Content-Type header, and include an automated test asserting GET / and those static assets return HTTP 200.",
        ]
      : [...adapter.engineerInstructions()];
  const nextLines = checkoutHasNext(input.checkout) || adapter.id === "nextjs" ? nextjsEngineerGuidance() : [];
  return [
    ...shared,
    ...nodeLines,
    ...nextLines,
    input.contracts,
    `Team: ${input.team}`,
    `Feature brief: ${input.title}`,
    input.plan === undefined || input.plan.trim() === "" ? "" : `Approved plan:\n${input.plan.trim()}`,
    input.requirements === undefined || input.requirements.trim() === ""
      ? ""
      : `Recent feature requirements:\n${input.requirements.trim()}`,
    "Implement the exact routes, query parameter names, and domain data from the approved plan and recent feature requirements.",
    input.charter === undefined || input.charter === "" ? "" : input.charter,
    input.issues === "" ? "Open handoff issues: none listed." : `Open handoff issues:\n${input.issues}`,
    `Repository context:\n${input.repoContext}`,
    input.repair === undefined ? "" : input.repair,
  ]
    .filter((line) => line !== "")
    .join("\n\n");
}

export const OPENCODE_BUILDER_RULES: readonly string[] = [
  "Never bind port 8080. When you run a temporary test server, always bind ephemeral port 0 or another free port, and never start a server on the port the portal already uses.",
  "Every HTML <form> on any rendered route must be wired to a real handler or query response that changes the page. Never ship a dead form whose submission leaves the page text unchanged.",
  "Before finishing your turn, run npm run build, npm test, and node scripts/trio-product-gate.mjs when that script is present in the repository, and fix every Fix: error those commands report before you exit, so the first attempt passes cleanly.",
];

function checkoutAutomatedTestPaths(root: string): string[] {
  return listCheckoutFiles(root, Number.POSITIVE_INFINITY).filter((file) => isAutomatedTestPath(file));
}

export function failingFileContext(root: string, files: readonly { readonly path: string; readonly content: string }[]): string {
  const listed = files
    .map((file) => {
      const path = join(root, file.path);
      const content = existsSync(path) ? readFileSync(path, "utf8") : file.content;
      return `## ${file.path}\n${capText(content, FILE_SNIPPET_CAP)}`;
    })
    .join("\n\n");
  const seen = new Set(files.map((file) => file.path.replaceAll("\\", "/")));
  const extras = checkoutAutomatedTestPaths(root)
    .filter((path) => !seen.has(path))
    .map((path) => `## ${path}\n${capText(readFileSync(join(root, path), "utf8"), FAILING_TEST_SNIPPET_CAP)}`);
  return capText([listed, ...extras].filter((part) => part !== "").join("\n\n"), FAILING_CONTEXT_CAP);
}

function preservedFilesLine(preservedFiles: readonly string[], unclosedPath?: string): string {
  if (preservedFiles.length === 0) return "";
  const list = preservedFiles.join(", ");
  const missingNote =
    unclosedPath !== undefined && unclosedPath !== ""
      ? ` Complete ${unclosedPath} and any remaining unfinished files.`
      : "";
  return `Previously written files remain on disk. Already-valid files preserved: ${list}.${missingNote} Emit ONLY the files that need changes (create, complete, or fix; full edits still allowed if needed) rather than regenerating unchanged valid files.`;
}

function manifestRepairPrompt(error: string, preservedFiles: readonly string[] = [], unclosedPath?: string): string {
  const preserved = preservedFilesLine(preservedFiles, unclosedPath);
  return withRepairHints(
    [
      "The previous reply failed manifest parsing or schema validation.",
      `Exact error:\n${capRepairExcerpt(error)}`,
      preserved,
      preserved === ""
        ? "Return the corrected complete delimited manifest with SUMMARY, TEST_COMMAND, DOCKERFILE_PATH, and <<<FILE: path>>> ... <<<END_FILE>>> blocks."
        : "Return a delimited manifest with SUMMARY, TEST_COMMAND, DOCKERFILE_PATH, and <<<FILE: path>>> ... <<<END_FILE>>> blocks for ONLY the files you need to create, complete, or fix.",
      "Keep files concise and close every <<<END_FILE>>> marker.",
      "Keep generated files concise and direct so reasoning models do not exhaust maxTokens.",
      "Keep summary under 300 characters (1-2 sentences) and put all code inside files (at least 1 file).",
    ]
      .filter((line) => line !== "")
      .join("\n\n"),
    error,
  );
}

function parseFailureDetail(message: string, reply: string, stopReason: string): string {
  const parts = [message];
  if (stopReason !== "") parts.push(`Model stopReason: ${stopReason}`);
  if (/unclosed <<<FILE/i.test(message)) {
    const tail = reply.trimEnd().slice(-600);
    if (tail !== "") parts.push(`Previous reply tail:\n${tail}`);
  }
  return parts.join("\n");
}

export function repairHints(output: string): string[] {
  const hints: string[] = [];
  if (
    /\b(?:beforeAll|afterAll)\b/.test(output) &&
    (/node:test|node --test/i.test(output) || /\b(?:beforeAll|afterAll) is not defined\b/i.test(output))
  ) {
    hints.push("Hint: node:test uses before/after; replace Jest beforeAll/afterAll.");
  }
  if (/ERR_MODULE_NOT_FOUND/.test(output)) {
    hints.push("Hint: import compiled files from ../dist/... and add a .js extension when the package is ESM.");
    if (/\/app\/[^\s']*(?:route|page)/.test(output)) {
      hints.push(
        "Hint: do not directly import .ts/.tsx Next.js App Router route or page files from node --test. Test exported logic from lib/*.ts, or boot the app with npm start on an ephemeral port and call the route over HTTP with built-in fetch.",
      );
    }
  }
  if (/TEST_TIMEOUT/.test(output)) {
    hints.push(
      `Hint: TEST_TIMEOUT means node --test did not exit before the timeout, usually because a spawned server stayed alive. Start Next.js directly with \`spawn(process.execPath, [join(process.cwd(), "node_modules/next/dist/bin/next"), "start", "-p", String(port)], { detached: true, stdio: "ignore" })\`, never \`npx next start\`, reuse that one server per test file, and tear down its whole process group in after() or finally with \`try { process.kill(-server.pid, "SIGKILL"); } catch {}\` so node --test exits as soon as the assertions pass.`,
    );
  }
  if (/npm run build/.test(output) && /Command failed|ENOTEMPTY|\.next/i.test(output)) {
    hints.push(
      "Hint: do not run npm run build inside test files; the runner builds first. Remove execSync(\"npm run build\") from tests so parallel node --test does not race on .next.",
    );
  }
  if (/(?:port|:)\s*3002\b/i.test(output)) {
    hints.push(
      "Hint: never hard-code port 3002 in Next.js tests. Pick an ephemeral free port with net.createServer().listen(0) and start next with -p String(port).",
    );
  }
  if (/EADDRINUSE/.test(output)) {
    hints.push("Hint: bind an ephemeral port with listen(0) or app.listen(0); do not hardcode port 3000.");
  }
  if (/did not start/i.test(output) || /ECONNREFUSED/.test(output)) {
    hints.push(
      "Hint: the server did not start in time. Allow at least 15 seconds for server startup, or test the route handlers directly without a tight 2 second timeout.",
    );
  }
  if (/Server start timeout/i.test(output) || /did not start/i.test(output)) {
    hints.push(
      `Hint: start Next.js directly once per test file (not \`next dev\`) with \`spawn(process.execPath, [join(process.cwd(), "node_modules/next/dist/bin/next"), "start", "-p", String(port)], { detached: true, stdio: "ignore" })\`, never \`npx next start\`, and never spawn a fresh server inside every individual test(). Allow up to 30 seconds for startup, and always tear the server down in after() or finally with \`try { process.kill(-server.pid, "SIGKILL"); } catch {}\`.`,
    );
  }
  if (/include the resolved product name/i.test(output)) {
    const named = /include the resolved product name (.+?) in the product/i.exec(output)?.[1]?.trim() ?? "";
    hints.push(
      named === ""
        ? "Hint: put the resolved product name in openapi.json (info.title), package.json (description or name), src/ controller or page text, or an HTML page title."
        : `Hint: ${productNameScanHint(named)}`,
    );
  }
  if (/dist\/src\//.test(output) && /(?:ERR_)?MODULE_NOT_FOUND/.test(output)) {
    hints.push("Hint: nest build emits src/app.module.ts to dist/app.module.js, not dist/src/app.module.js.");
  }
  if (/unclosed <<<FILE/i.test(output)) {
    hints.push("Hint: close every <<<FILE: path>>> block with <<<END_FILE>>>.");
    hints.push(
      "Hint: Previous reply was cut off or missed <<<END_FILE>>>. Keep files concise and close every <<<FILE:...>>> block with <<<END_FILE>>>.",
    );
  }
  if (
    /["']use client["']/.test(output) ||
    ((/\b(?:useState|useEffect|useMemo|useCallback|useRef|useReducer)\b/.test(output) || /event handler/i.test(output)) &&
      /Client Component|React Hook|hooks?/i.test(output))
  ) {
    hints.push('Hint: put "use client"; at line 1 of any component that uses React hooks or browser event handlers.');
  }
  if (/supertest/.test(output) && /(?:MODULE_NOT_FOUND|Cannot find module)/i.test(output)) {
    hints.push(
      "Hint: write tests with node:test, node:assert/strict, and built-in fetch. Do not import uninstalled packages such as supertest.",
    );
  }
  if (/class-validator|class-transformer/i.test(output)) {
    hints.push(
      "Hint: do not import class-validator or class-transformer unless they are listed in package.json; validate inputs with plain TypeScript checks and BadRequestException.",
    );
  }
  if (/\bTS2564\b/.test(output) || /has no initializer/i.test(output)) {
    hints.push("Hint: declare DTOs as an interface or add !: or ? so strict TypeScript does not raise TS2564.");
  }
  if (
    /(?:\b201\b\s*!==\s*\b200\b|\b200\b\s*!==\s*\b201\b)/.test(output) ||
    (/\bexpected:?\s*200\b/i.test(output) && /\b(?:actual|received|got):?\s*201\b/i.test(output)) ||
    (/\b(?:actual|received|got):?\s*201\b/i.test(output) && /\bexpected:?\s*200\b/i.test(output))
  ) {
    hints.push("Hint: NestJS @Post() returns HTTP 201 by default unless @HttpCode(200) is set.");
  }
  if (/cannot have two parallel pages that resolve to the same path/i.test(output)) {
    hints.push(
      "Hint: remove the colliding route.* file and keep the UI page at app/<dir>/page.tsx. Put the API handler at app/api/.../route.ts.",
    );
  }
  if (/Unexpected any/i.test(output) || /@typescript-eslint\/no-explicit-any/.test(output)) {
    hints.push("Hint: replace every any with an explicit TypeScript interface or unknown with type narrowing.");
  }
  if (
    /typeof globalThis/.test(output) ||
    /Unexpected any/i.test(output) ||
    /@typescript-eslint\/no-explicit-any/.test(output) ||
    /\bas any\b/.test(output)
  ) {
    hints.push(
      'Hint: use a typed module-level const array or Map instead of globalThis or as any, and export const dynamic = "force-dynamic"; on Next.js API routes.',
    );
  }
  if (
    (/AssertionError|ERR_ASSERTION|\bassert\./.test(output) &&
      /\bPOST\b/.test(output) &&
      /\bGET\b/.test(output) &&
      /\/api\//.test(output)) ||
    (/assert\.ok\(after\.some/.test(output) && /\/api\//.test(output))
  ) {
    hints.push(
      'Hint: if a GET after a POST on a Next.js API route misses data written by the POST, export const dynamic = "force-dynamic"; on the route handler so GET is not statically cached at build time.',
    );
  }
  if (/should not be imported outside of pages\/_document/i.test(output) || /next\/document/.test(output)) {
    hints.push(
      "Hint: remove any next/document import and pages/ files and keep all pages under app/ using app/layout.tsx.",
    );
  }
  if (/no-unused-vars/.test(output) || /is defined but never used/.test(output)) {
    hints.push("Hint: Remove every unused import and unused variable reported by ESLint.");
    if (/'(?:request|req)' is defined but never used/.test(output)) {
      hints.push(
        "Hint: when a Next.js route handler does not read the request, declare it with no parameter, for example export async function GET(), and remove any unused NextRequest import. Never add an eslint-disable comment.",
      );
    } else if (/'NextRequest' is defined but never used/.test(output)) {
      hints.push(
        "Hint: remove the unused NextRequest import, and declare a Next.js route handler that does not read the request with no parameter, for example export async function GET(). Never add an eslint-disable comment.",
      );
    }
  }
  if (/Type 'unknown' is not assignable to type 'ReactNode'/.test(output)) {
    hints.push(
      "Hint: define an explicit TypeScript interface with string fields, or narrow and wrap with String(...), instead of rendering unknown in JSX.",
    );
  }
  if (
    /'(?:process|fetch|Response|URL)' is not defined/.test(output) ||
    /\bno-undef\b/.test(output)
  ) {
    hints.push(
      "Hint: rename any .js App Router route or page file to .ts/.tsx (route.ts) and import NextResponse from next/server.",
    );
  }
  return hints;
}

function withRepairHints(prompt: string, output: string): string {
  const hints = repairHints(output);
  return hints.length === 0 ? prompt : `${prompt}\n\n${hints.join("\n")}`;
}

function testRepairPrompt(testOutput: string, files: string, preservedFiles: readonly string[] = []): string {
  const preserved = preservedFilesLine(preservedFiles);
  return withRepairHints(
    [
      "The previous files failed the local automated test command.",
      `Exact test failure stdout/stderr:\n${capRepairExcerpt(testOutput)}`,
      files === "" ? "" : `Failing files:\n${files}`,
      preserved === ""
        ? "Previously written files remain on disk. Emit ONLY the files you need to create, complete, or fix (at least 1 file) rather than regenerating unchanged valid files."
        : preserved,
      "Keep summary under 300 characters and use \"node --test\" or \"npm test\".",
      "Keep generated files concise and direct so reasoning models do not exhaust maxTokens.",
      "Return a corrected delimited manifest with SUMMARY, TEST_COMMAND, DOCKERFILE_PATH, and <<<FILE: path>>> ... <<<END_FILE>>> blocks. Close every <<<END_FILE>>> marker.",
    ]
      .filter((line) => line !== "")
      .join("\n\n"),
    files === "" ? testOutput : `${testOutput}\n${files}`,
  );
}

function otherRepairPrompt(error: string, preservedFiles: readonly string[] = []): string {
  const preserved = preservedFilesLine(preservedFiles);
  const instruction =
    preserved === ""
      ? "Return the corrected complete delimited manifest with SUMMARY, TEST_COMMAND, DOCKERFILE_PATH, and <<<FILE: path>>> ... <<<END_FILE>>> blocks. Close every <<<END_FILE>>> marker."
      : `${preserved}\nReturn a delimited manifest with SUMMARY, TEST_COMMAND, DOCKERFILE_PATH, and <<<FILE: path>>> ... <<<END_FILE>>> blocks for ONLY the files you need to create, complete, or fix. Close every <<<END_FILE>>> marker.`;
  return withRepairHints(
    `Repair the previous attempt. Exact error:\n${capRepairExcerpt(error)}\nKeep generated files concise and direct so reasoning models do not exhaust maxTokens.\n${instruction}`,
    error,
  );
}

function isManifestFailure(error: string): boolean {
  return /not valid JSON|not a JSON object|file manifest schema|refused to write|keep the existing framework|uninstalled package|dockerfilePath must be a relative path|testCommand must be a local|delimited manifest|unclosed <<<FILE/i.test(
    error,
  );
}

export function requestedHexColours(text: string): string[] {
  const found = new Set<string>();
  for (const match of text.matchAll(/#[0-9a-fA-F]{6}\b/g)) {
    found.add(match[0].toLowerCase());
  }
  return [...found].sort();
}

function htmlCssBundle(root: string): string {
  const files: string[] = [];
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop();
    if (dir === undefined) continue;
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === ".git" || entry.name === "dist") continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(path);
        continue;
      }
      if (/\.(?:html|css)$/i.test(entry.name)) files.push(path);
    }
  }
  return files
    .sort()
    .map((path) => readFileSync(path, "utf8"))
    .join("\n")
    .toLowerCase();
}

export function missingRequestedHexColours(root: string, brief: string): string[] {
  const requested = requestedHexColours(brief);
  if (requested.length === 0) return [];
  const bundle = htmlCssBundle(root);
  return requested.filter((colour) => !bundle.includes(colour));
}

function packageHasGate(root: string): boolean {
  const pkgPath = join(root, "package.json");
  if (!existsSync(pkgPath)) return false;
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { scripts?: { gate?: unknown } };
    return typeof pkg.scripts?.gate === "string" && pkg.scripts.gate.trim() !== "";
  } catch {
    return false;
  }
}

export async function verifyGeneratedProduct(input: {
  readonly root: string;
  readonly title: string;
  readonly issues?: string;
  readonly team?: string;
}): Promise<{ ok: boolean; out: string }> {
  if (existsSync(join(input.root, "pnpm-lock.yaml")) && existsSync(join(input.root, "pnpm-workspace.yaml"))) {
    const locked = spawnSync("pnpm", ["install", "--lockfile-only", "--ignore-scripts"], {
      cwd: input.root,
      encoding: "utf8",
      timeout: 300_000,
      env: { ...process.env, COREPACK_ENABLE_DOWNLOAD_PROMPT: "0" },
    });
    if (locked.status !== 0) {
      return { ok: false, out: "Fix: could not write pnpm-lock.yaml with pnpm install --lockfile-only. " + String(locked.stdout ?? "") + String(locked.stderr ?? "") + (locked.error ? locked.error.message : "") };
    }
  }
  const booted = await bootProductHttp(input.root);
  if (!booted.ok) return booted;
  const missing = missingRequestedHexColours(input.root, input.title);
  if (missing.length > 0) {
    return { ok: false, out: `Fix: include every requested hex colour in the HTML or CSS: ${missing.join(", ")}.` };
  }
  const pkgPath = join(input.root, "package.json");
  let testScript = "";
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { scripts?: { test?: unknown } };
      testScript = typeof pkg.scripts?.test === "string" ? pkg.scripts.test : "";
    } catch {
      testScript = "";
    }
  }
  if (testScript.trim() !== "") {
    const suite = runTests(input.root, "npm test");
    if (!suite.ok) return { ok: false, out: `Fix: npm test failed.
${suite.out}` };
  }
  if (packageHasGate(input.root)) {
    const gated = runTests(
      input.root,
      "npm run gate",
      undefined,
      { TRIO_EVALUATOR: "1", ...(input.team === undefined || input.team === "" ? {} : { TRIO_TEAM: input.team }) },
    );
    if (!gated.ok) return { ok: false, out: gated.out };
  }
  const charterProblems = productCharterProblems(input.root);
  if (charterProblems.length > 0) return { ok: false, out: charterProblems.join("\n") };
  return { ok: true, out: booted.out };
}

export function checkoutFileSnapshot(root: string): Map<string, Uint8Array> {
  const snapshot = new Map<string, Uint8Array>();
  for (const path of listAllCheckoutFiles(root)) {
    snapshot.set(path, readFileSync(join(root, path)));
  }
  return snapshot;
}

export function changedSinceSnapshot(root: string, before: ReadonlyMap<string, Uint8Array>): string[] {
  const after = checkoutFileSnapshot(root);
  const changed = new Set<string>();
  for (const [path, content] of after) {
    if (!bytesEqual(before.get(path), content)) changed.add(path);
  }
  for (const path of before.keys()) {
    if (!after.has(path)) changed.add(path);
  }
  const ignored = spawnSync("git", ["ls-files", "--others", "--ignored", "--exclude-standard", "-z"], {
    cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024,
  });
  if (ignored.status === 0) {
    for (const path of String(ignored.stdout).split(String.fromCharCode(0))) {
      if (path !== "") changed.delete(path);
    }
    const missing = [...changed].filter((path) => !after.has(path));
    if (missing.length > 0) {
      const checked = spawnSync("git", ["check-ignore", "-z", "--stdin"], {
        cwd: root, input: missing.join(String.fromCharCode(0)) + String.fromCharCode(0), encoding: "utf8", maxBuffer: 64 * 1024 * 1024,
      });
      if (checked.status === 0 || checked.status === 1) {
        for (const path of String(checked.stdout).split(String.fromCharCode(0))) {
          if (path !== "") changed.delete(path);
        }
      }
    }
  }
  return [...changed].sort();
}

function isGateOwnedPath(path: string): boolean {
  return path === "scripts/trio-product-gate.mjs" || path.startsWith(".github/") || path === "package.json";
}

function isProductSourcePath(path: string): boolean {
  if (isAutomatedTestPath(path) || isGateOwnedPath(path)) return false;
  return /\.(?:js|mjs|cjs|ts|tsx|html|css|json)$/i.test(path) || path === "Dockerfile" || path.endsWith("/Dockerfile");
}

const NEGATED_PATH_PREFIX =
  /(?:^|[\s,;:(])(?:not|instead of|rather than|(?:don['’]t|do not)\s+(?:touch|edit|create|use|modify|commit))\s+[`'"(\[ ]*$/i;

function pathMentionIsNegated(brief: string, pathStart: number): boolean {
  return NEGATED_PATH_PREFIX.test(brief.slice(Math.max(0, pathStart - 48), pathStart));
}

export function requestedFilePaths(brief: string): string[] {
  const found = new Set<string>();
  const negated = new Set<string>();
  const pattern = /(?:^|[\s`'"(\[])((?:app|src|tests?|packages|lib|pages|components)\/[A-Za-z0-9_./-]+\.[A-Za-z0-9]+)/g;
  for (const match of brief.matchAll(pattern)) {
    const path = (match[1] ?? "").replace(/[.,;:]+$/, "");
    if (path === "" || path.includes("..")) continue;
    const pathStart = (match.index ?? 0) + match[0].length - (match[1] ?? "").length;
    if (pathMentionIsNegated(brief, pathStart)) negated.add(path);
    else found.add(path);
  }
  return [...found].filter((path) => !negated.has(path)).sort();
}

async function generateProductWithToolLoop(input: {
  readonly checkout: string;
  readonly team: string;
  readonly title: string;
  readonly plan?: string;
  readonly requirements?: string;
  readonly provider: ModelProvider;
  readonly issues?: string;
  readonly dataDir?: string;
  readonly teamDir?: string;
  readonly stack?: string;
  readonly contracts?: string;
  readonly pathOwnership?: PathOwnershipConfig | null;
  readonly refactorOnly?: boolean;
}, driverName: "tool-loop" | "opencode" = "tool-loop"): Promise<GenerateResult> {
  const preRun = await refuseFailedBaseline(input.checkout);
  if (preRun !== undefined) return preRun;
  const converse = input.provider.converseTools;
  if (converse === undefined && driverName !== "opencode") {
    throw new Error("Fix: the configured model provider does not support native tool calling.");
  }
  const written = new Set<string>();
  const originals = new Map<string, string | undefined>();
  const originalPackage = readPackageJson(input.checkout);
  const charterHints = loadResolvedCharter(input.dataDir);
  const charterText = formatCharterContext(charterHints);
  const productName = charterHints.find((slot) => slot.title === "Product name")?.content.trim() ?? "";
  const productNameReminder =
    productName === ""
      ? ""
      : `Include the resolved product name ${productName} in the repo primary surface or spec file: ${productNameScanHint(productName)}`;
  rememberOriginal(input.checkout, "package.json", originals);
  rememberOriginal(input.checkout, ".trio/charter.json", originals);
  rememberOriginal(input.checkout, ".gitignore", originals);
  untrackLegacyBuildArtefacts(input.checkout);
  const snapshot = writeCharterSnapshot(input.checkout, charterHints);
  if (snapshot !== undefined) written.add(snapshot);
  const preDelivery = checkoutFileSnapshot(input.checkout);
  const failGeneration = (result: GenerateResult): GenerateResult => {
    restoreOriginals(input.checkout, originals);
    restoreStagedBuildArtefactDeletions(input.checkout);
    if (!keepPartialProductWork(input.checkout)) {
      if (isDefaultBranch(input.checkout)) {
        restoreBaseline(input.checkout, preDelivery);
      } else {
        resetFailedCheckoutToMain(input.checkout);
      }
    }
    return result;
  };
  if (input.pathOwnership !== undefined) preparePathOwnership(input.checkout, input.pathOwnership);
  const ownershipOverlaps = input.pathOwnership ? ownershipOverlapProblems(input.pathOwnership) : [];
  if (ownershipOverlaps.length > 0) {
    return failGeneration({ ok: false, unavailable: false, detail: ownershipOverlaps.join("\n"), summary: "", files: [], testOutput: "" });
  }
  const ownershipContext = input.pathOwnership ? pathOwnershipReadOnlyContext(input.checkout, input.pathOwnership) : "";
  const siblingContracts = [prepareSiblingContracts(input.checkout, input.dataDir), ownershipContext].filter((part) => part !== "").join("\n\n");
  const adapter = resolveStackAdapter(input.stack, input.checkout);
  for (const file of attachProductGate(input.checkout, charterHints, adapter.id)) written.add(file);
  linkPortalBrowserCheckers(input.checkout);
  ensureNodeModulesIgnored(input.checkout);
  const baseline = checkoutFileSnapshot(input.checkout);
  const teamScope = loadTeamScope(input.team, [input.checkout, ...siblingScopeRoots(input.checkout, input.dataDir)], input.pathOwnership);
  const observedCalls: Call[] = [];
  const requestText = [input.title, input.plan ?? "", input.requirements ?? ""].join("\n");
  const dependencyRule = "If a backend route or field is missing and it belongs to another team's owned paths or context, do not retry by pointing the call at a different existing route. Leave the call as it is; Trio stops and raises a cross-team dependency on the owning team. Edit only files inside this team's owned paths; work in another team's paths is raised as a cross-team request to that team.";
  const dependencyCheck = (): CrossTeamDependency[] => {
    for (const call of extractFrontendCalls(input.checkout)) {
      if (!observedCalls.some((item) => item.method === call.method && item.path === call.path)) observedCalls.push(call);
    }
    const routes = crossTeamDependencies({
      checkout: input.checkout,
      scope: teamScope,
      ...(input.dataDir === undefined ? {} : { dataDir: input.dataDir }),
      requestText,
      observedCalls,
    });
    const ownership = ownershipDependencies(teamScope, pathOwnershipProblems(input.checkout, undefined, input.team));
    const all = [...routes];
    for (const item of ownership) {
      if (!all.some((entry) => entry.ownerTeam === item.ownerTeam && entry.contract === item.contract)) all.push(item);
    }
    return all;
  };
  const checkDependencies = (): { readonly dependencies: CrossTeamDependency[]; readonly unowned?: string } => {
    try {
      return { dependencies: dependencyCheck() };
    } catch (error) {
      if (error instanceof UnownedRouteError) return { dependencies: [...error.dependencies], unowned: error.message };
      throw error;
    }
  };

  const requestedPaths = requestedFilePaths([input.title, input.plan ?? ""].join("\n"));
  if (existsSync(join(input.checkout, "scripts/trio-product-gate.mjs"))) {
    const currentGate: [string, string][] = [
      ["scripts/trio-product-gate.mjs", productGateScript(adapter.id)],
      [".github/workflows/trio-product-gate.yml", workflowText(loadProductPolicyFile(input.checkout).qualityTools)],
    ];
    for (const [path, content] of currentGate) {
      const target = join(input.checkout, path);
      if (existsSync(target) && readFileSync(target, "utf8") !== content) {
        rememberOriginal(input.checkout, path, originals);
        writeFileSync(target, content);
        baseline.set(path, readFileSync(target));
      }
    }
  }
  const canEditLintConfig = input.pathOwnership === undefined || input.pathOwnership === null || pathOwnershipProblems(input.checkout, ["packages/eslint-config/next.js"], input.pathOwnership.team).length === 0;
  if (canEditLintConfig && isTurboAppsMonorepo(input.checkout) && browserAppsInScope(input.checkout).length > 0) {
    const lintDirs = existsSync(join(input.checkout, "packages")) ? readdirSync(join(input.checkout, "packages")) : [];
    for (const name of lintDirs) {
      for (const file of ["package.json", "base.js", "next.js"]) {
        const path = "packages/" + name + "/" + file;
        if (name.includes("eslint-config")) rememberOriginal(input.checkout, path, originals);
      }
    }
    for (const path of ensurePlaywrightLintRules(input.checkout)) {
      baseline.set(path, readFileSync(join(input.checkout, path)));
    }
  }

  const brief = [
    "You are the Trio Engineer. Implement the feature brief by editing files directly in the repository worktree with the provided tools. Do not reply with file contents or delimited file blocks.",
    driverName === "opencode"
      ? "Inspect the repository with your file and shell tools inside the repository worktree before changing anything."
      : "Inspect the repository with list_files, read_file, and search_files before changing anything.",
    driverName === "opencode"
      ? "Create, replace, and change files with your file tools inside the repository worktree."
      : "Create or replace files with write_file, and change existing files with edit_file.",
    driverName === "opencode"
      ? "Verify your work with your shell tools inside the repository worktree, for example npm run build, npm test, or a targeted typecheck or test command, and fix any failure it reports."
      : "Verify your work with run_command, for example npm run build, npm test, or a targeted typecheck or test command, and fix any failure it reports.",
    "When the implementation is complete and verified, stop calling tools and reply with a short summary.",
    "Delivery requires a passing pnpm run gate on the exact tree you finish with. Run pnpm run gate before you stop. If it fails, fix the reported cause and run pnpm run gate again. Trio refuses to open a delivery unless that passing run stamped this exact tree.",
    "Write ZERO code comments (no `//` or `/* */`) unless a comment contains an external `http://` or `https://` URL for an upstream bug.",
    "Write real runtime automated tests that exercise behaviour. Start the app or import its modules, send requests, and assert responses.",
    "Never overwrite scripts/trio-product-gate.mjs or .github/workflows/trio-gate.yml.",
    "Never run git commit --amend, git rebase, or git reset on existing commits; leave edits in the working tree or create a new commit.",
    dependencyRule,
    ...(driverName === "opencode" ? OPENCODE_BUILDER_RULES : []),
    `Team: ${input.team}`,
    `Feature brief: ${input.title}`,
    input.plan === undefined || input.plan.trim() === "" ? "" : `Approved plan:\n${input.plan.trim()}`,
    input.requirements === undefined || input.requirements.trim() === ""
      ? ""
      : `Recent feature requirements:\n${input.requirements.trim()}`,
    charterText === "" && productNameReminder === ""
      ? ""
      : [charterText, productNameReminder].filter((part) => part !== "").join("\n"),
    input.issues === undefined || input.issues === "" ? "Open handoff issues: none listed." : `Open handoff issues:\n${input.issues}`,
    [input.contracts ?? "", siblingContracts].filter((part) => part.trim() !== "").join("\n\n"),
    `Repository context:\n${generationContext(input.checkout)}`,
    ...adapter.engineerInstructions().filter((line) => !line.includes("<<<")),
  ]
    .filter((line) => line !== "")
    .join("\n\n");
  const evaluateGates = async (): Promise<GateEvaluation> => {
    setCostPhase("evaluating", input.checkout);
    return evaluateCurrentTree();
  };
  const evaluateCurrentTree = async (): Promise<GateEvaluation> => {
    const changedNow = changedSinceSnapshot(input.checkout, baseline);
    const emptyProblems = emptyDeliveryProblems(input.checkout);
    const contractProblems = [...siblingContractProblems(input.checkout), ...pathOwnershipProblems(input.checkout, undefined, input.team)];
    const checked = checkDependencies();
    const dependencies = checked.dependencies;
    if (checked.unowned !== undefined) {
      recordDependencies(input.checkout, input.dataDir, dependencies);
      return { ok: false, stop: true, output: [...emptyProblems, ...contractProblems, checked.unowned, ...dependencies.map((item) => item.message)].join("\n") };
    }
    if (dependencies.length > 0) {
      recordDependencies(input.checkout, input.dataDir, dependencies);
      return { ok: false, stop: true, output: [...emptyProblems, ...contractProblems, ...dependencies.map((item) => item.message)].join("\n") };
    }
    if (emptyProblems.length > 0 || contractProblems.length > 0) {
      return { ok: false, output: [...emptyProblems, ...contractProblems].join("\n") };
    }
    const stampProblem = deliveryStampProblem(input.checkout);
    if (stampProblem !== undefined) return { ok: false, feedback: true, output: stampProblem };
    ensureTurborepoTestSetup(input.checkout);
    for (const path of changedNow) written.add(path);
    const changedFiles = changedNow
      .filter((path) => existsSync(join(input.checkout, path)))
      .map((path) => {
        try {
          return { path, content: readFileSync(join(input.checkout, path), "utf8") };
        } catch {
          return { path, content: "" };
        }
      });
    const problems: string[] = [];
    for (const file of changedFiles) {
      if (!safeRelativePath(file.path)) problems.push(`Fix: ${file.path} is not a safe relative path.`);
      if (SECRET.test(file.content) || SECRET.test(file.path)) problems.push(`Fix: ${file.path} contains a hardcoded secret.`);
    }
    const gateOwned = new Map<string, string>([
      ["scripts/trio-product-gate.mjs", productGateScript(adapter.id)],
      [".github/workflows/trio-product-gate.yml", workflowText(loadProductPolicyFile(input.checkout).qualityTools)],
    ]);
    const modelChangedFiles = changedFiles.filter((file) => gateOwned.get(file.path) !== file.content);
    problems.push(...scaffoldManifestProblems(input.checkout, modelChangedFiles, originalPackage));
    const writtenNow = changedNow;
    const syntax = checkWrittenJavaScript(input.checkout, writtenNow);
    if (!syntax.ok) problems.push(`Fix: JavaScript syntax check failed.\n${capTestFailure(syntax.out, TEST_FAILURE_CAP)}`);
    const dockerfilePath = existsSync(join(input.checkout, "Dockerfile")) ? "Dockerfile" : "Dockerfile";
    const dockerProblems = productDockerProblems(input.checkout, dockerfilePath);
    if (dockerProblems.length > 0 || !dockerfileValid(input.checkout, dockerfilePath)) {
      problems.push(dockerProblems[0] ?? `Fix: ${dockerfilePath} is missing or is not a valid Dockerfile.`);
    }
    if (!checkoutHasAutomatedTests(input.checkout, writtenNow)) {
      problems.push("Fix: add automated tests for the product.");
    }
    if (process.env.TRIO_REFACTOR_ONLY !== "1" && changedNow.some((path) => isProductSourcePath(path)) && !changedNow.some((path) => isAutomatedTestPath(path))) {
      problems.push(
        "Fix: product source changed without adding or updating an automated test under tests/. Add or update a runtime automated test that covers the changed behaviour.",
      );
    }
    const missingRequested = requestedPaths.filter((path) => !existsSync(join(input.checkout, path)));
    if (missingRequested.length > 0) {
      problems.push(missingRequested.map((path) => `Fix: requested file ${path} is missing`).join("\n"));
    }
    const reported = generatedTestProblems(input.checkout);
    const hygiene = adapter.skipNodeHygiene
      ? reported.filter(
          (problem) =>
            problem.includes("must not load TypeScript source") ||
            problem.includes("runs a nested build") ||
            problem.includes("hardcodes port 3002") ||
            problem.includes("reads application source") ||
            problem.includes("only reads source files"),
        )
      : reported;
    problems.push(...hygiene);
    if (problems.length > 0) return { ok: false, output: [...new Set(problems)].join("\n") };
    rememberOriginal(input.checkout, ".gitignore", originals);
    ensureNodeModulesIgnored(input.checkout);
    const tested = runTests(input.checkout, "npm test");
    if (!tested.ok) return { ok: false, output: `Fix: automated tests failed.\n${capTestFailure(tested.out, TEST_FAILURE_CAP)}` };
    for (const path of [
      "scripts/trio-product-gate.mjs",
      ".github/workflows/trio-product-gate.yml",
      "package.json",
      ".trio/charter.json",
    ]) {
      rememberOriginal(input.checkout, path, originals);
    }
    const attached = attachProductGate(input.checkout, charterHints, adapter.id);
    for (const file of attached) written.add(file);
    const verified = await verifyGeneratedProduct({
      root: input.checkout,
      title: input.title,
      issues: input.issues ?? "",
      team: input.team,
    });
    if (!verified.ok) return { ok: false, output: verified.out };
    return { ok: true, output: `${tested.out}\n${verified.out}` };
  };
  const driver = selectBuilderDriver(driverName);
  const launch = paidAttemptLaunchFromEnvironment();
  if (launch !== undefined && !launch.allowed) {
    return failGeneration({ ok: false, unavailable: false, detail: launch.reason, summary: "", files: [], testOutput: "" });
  }
  const previousModelReason = process.env.TRIO_MODEL_REASON;
  const previousModel = process.env.TRIO_MODEL;
  if (launch !== undefined && launch.allowed) {
    process.env.TRIO_MODEL = launch.model;
    process.env.TRIO_MODEL_REASON = launch.reason;
  }
  const previousTeamDir = process.env.TRIO_TEAM_DIR;
  try {
    if (input.teamDir !== undefined && input.teamDir !== "") process.env.TRIO_TEAM_DIR = input.teamDir;
    const result = await driver.run({
      worktree: input.checkout,
      system:
        driverName === "opencode"
          ? "You are a software builder working inside one repository worktree. Use your file and shell tools inside the repository worktree. Never answer with delimited file blocks. Stay inside the worktree."
          : "You are a software builder working inside one repository worktree. Inspect files with list_files, read_file, and search_files, change them with write_file and edit_file, and verify with run_command. Never answer with delimited file blocks. Stay inside the worktree.",
      brief,
      converse: async (request) => {
        if (costCapReached()) throw new Error(COST_CAP_MESSAGE);
        if (converse === undefined) throw new Error("Fix: the configured model provider does not support native tool calling.");
        return converse.call(input.provider, request);
      },
      evaluateGates,
    });
    if (previousTeamDir === undefined) delete process.env.TRIO_TEAM_DIR;
    else process.env.TRIO_TEAM_DIR = previousTeamDir;
    if (previousModelReason === undefined) delete process.env.TRIO_MODEL_REASON;
    else process.env.TRIO_MODEL_REASON = previousModelReason;
    if (previousModel === undefined) delete process.env.TRIO_MODEL;
    else process.env.TRIO_MODEL = previousModel;
    if (result.ok) {
      setCostPhase("delivering", input.checkout);
      const files = [...written].sort();
      return {
        ok: true,
        unavailable: false,
        detail: result.notes.join("\n"),
        summary: input.title.slice(0, 300),
        files,
        testOutput: result.notes.join("\n"),
      };
    }
    return failGeneration({
      ok: false,
      unavailable: false,
      detail: `${result.notes.join("\n")}\n${result.lastFailure}`,
      summary: "",
      files: [...written].sort(),
      testOutput: result.lastFailure,
    });
  } catch (error) {
    if (previousTeamDir === undefined) delete process.env.TRIO_TEAM_DIR;
    else process.env.TRIO_TEAM_DIR = previousTeamDir;
    if (previousModelReason === undefined) delete process.env.TRIO_MODEL_REASON;
    else process.env.TRIO_MODEL_REASON = previousModelReason;
    if (previousModel === undefined) delete process.env.TRIO_MODEL;
    else process.env.TRIO_MODEL = previousModel;
    const lastError = error instanceof Error ? error.message : "Fix: code generation failed.";
    const healthDir = loopHealthTeamDir(input.checkout, input.teamDir);
    if (healthDir !== undefined) {
      const previous = readLoopHealthRecords(healthDir).at(-1)?.attempt ?? 0;
      recordLoopHealthAttempt({ teamDir: healthDir, attempt: previous + 1, gateOk: false, aborted: true, output: lastError });
    }
    if (credentialsUnavailable(error)) {
      return failGeneration({ ok: false, unavailable: true, detail: lastError, summary: "", files: [], testOutput: lastError });
    }
    return failGeneration({
      ok: false,
      unavailable: false,
      detail: lastError,
      summary: "",
      files: [...written].sort(),
      testOutput: lastError,
    });
  }
}


async function refuseFailedBaseline(checkout: string): Promise<GenerateResult | undefined> {
  const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: checkout, encoding: "utf8" });
  const base = spawnSync("git", ["rev-parse", "origin/main"], { cwd: checkout, encoding: "utf8" });
  const status = spawnSync("git", ["status", "--porcelain"], { cwd: checkout, encoding: "utf8" });
  const untouched = head.status === 0 && base.status === 0 && String(head.stdout).trim() === String(base.stdout).trim() && String(status.stdout ?? "").trim() === "";
  if (!untouched) return undefined;
  const checked = await preRunProductGate(checkout);
  if (checked.ok) return undefined;
  const detail = "Fix: the untouched target repository failed the product gate before any builder turn.\n" + checked.findings.join("\n");
  return { ok: false, unavailable: false, detail, summary: "", files: [], testOutput: detail };
}

export async function generateProduct(input: Parameters<typeof generateProductInner>[0]): Promise<GenerateResult> {
  const previous = process.env.TRIO_REFACTOR_ONLY;
  if (input.refactorOnly === true) process.env.TRIO_REFACTOR_ONLY = "1";
  else delete process.env.TRIO_REFACTOR_ONLY;
  try {
    return await generateProductInner(input);
  } finally {
    if (previous === undefined) delete process.env.TRIO_REFACTOR_ONLY;
    else process.env.TRIO_REFACTOR_ONLY = previous;
  }
}

async function generateProductInner(input: {
  readonly checkout: string;
  readonly team: string;
  readonly title: string;
  readonly plan?: string;
  readonly requirements?: string;
  readonly provider: ModelProvider;
  readonly issues?: string;
  readonly dataDir?: string;
  readonly teamDir?: string;
  readonly stack?: string;
  readonly contracts?: string;
  readonly pathOwnership?: PathOwnershipConfig | null;
  readonly refactorOnly?: boolean;
}): Promise<GenerateResult> {
  const driverName = resolveBuilderDriver({ roots: [input.checkout, input.dataDir] });
  if (driverName === "opencode" || (supportsToolCalling(input.provider) && driverName === "tool-loop")) {
    return generateProductWithToolLoop(input, driverName);
  }
  let repair: string | undefined;
  let lastError = "Fix: code generation did not run.";
  const notes: string[] = [];
  const written = new Set<string>();
  const writtenFiles = (): string[] => [...written].sort();
  const originals = new Map<string, string | undefined>();
  const originalPackage = readPackageJson(input.checkout);
  const charterHints = loadResolvedCharter(input.dataDir);
  const charterText = formatCharterContext(charterHints);
  const productName = charterHints.find((slot) => slot.title === "Product name")?.content.trim() ?? "";
  const productNameReminder =
    productName === ""
      ? ""
      : `Include the resolved product name ${productName} in the repo primary surface or spec file: ${productNameScanHint(productName)}`;
  rememberOriginal(input.checkout, "package.json", originals);
  rememberOriginal(input.checkout, ".trio/charter.json", originals);
  rememberOriginal(input.checkout, ".gitignore", originals);
  untrackLegacyBuildArtefacts(input.checkout);
  const snapshot = writeCharterSnapshot(input.checkout, charterHints);
  if (snapshot !== undefined) written.add(snapshot);
  const preDelivery = checkoutFileSnapshot(input.checkout);
  const failGeneration = (result: GenerateResult): GenerateResult => {
    restoreOriginals(input.checkout, originals);
    restoreStagedBuildArtefactDeletions(input.checkout);
    if (!keepPartialProductWork(input.checkout)) {
      if (isDefaultBranch(input.checkout)) {
        restoreBaseline(input.checkout, preDelivery);
      } else {
        resetFailedCheckoutToMain(input.checkout);
      }
    }
    return result;
  };
  if (input.pathOwnership !== undefined) preparePathOwnership(input.checkout, input.pathOwnership);
  const ownershipOverlaps = input.pathOwnership ? ownershipOverlapProblems(input.pathOwnership) : [];
  if (ownershipOverlaps.length > 0) {
    return failGeneration({ ok: false, unavailable: false, detail: ownershipOverlaps.join("\n"), summary: "", files: [], testOutput: "" });
  }
  const ownershipContext = input.pathOwnership ? pathOwnershipReadOnlyContext(input.checkout, input.pathOwnership) : "";
  const siblingContracts = [prepareSiblingContracts(input.checkout, input.dataDir), ownershipContext].filter((part) => part !== "").join("\n\n");
  const baseline = checkoutFileSnapshot(input.checkout);
  const teamScope = loadTeamScope(input.team, [input.checkout, ...siblingScopeRoots(input.checkout, input.dataDir)], input.pathOwnership);
  const observedCalls: Call[] = [];
  const requestText = [input.title, input.plan ?? "", input.requirements ?? ""].join("\n");
  const dependencyRule = "If a backend route or field is missing and it belongs to another team's owned paths or context, do not retry by pointing the call at a different existing route. Leave the call as it is; Trio stops and raises a cross-team dependency on the owning team. Edit only files inside this team's owned paths; work in another team's paths is raised as a cross-team request to that team.";
  const dependencyCheck = (): CrossTeamDependency[] => {
    for (const call of extractFrontendCalls(input.checkout)) {
      if (!observedCalls.some((item) => item.method === call.method && item.path === call.path)) observedCalls.push(call);
    }
    const routes = crossTeamDependencies({
      checkout: input.checkout,
      scope: teamScope,
      ...(input.dataDir === undefined ? {} : { dataDir: input.dataDir }),
      requestText,
      observedCalls,
    });
    const ownership = ownershipDependencies(teamScope, pathOwnershipProblems(input.checkout, undefined, input.team));
    const all = [...routes];
    for (const item of ownership) {
      if (!all.some((entry) => entry.ownerTeam === item.ownerTeam && entry.contract === item.contract)) all.push(item);
    }
    return all;
  };
  const checkDependencies = (): { readonly dependencies: CrossTeamDependency[]; readonly unowned?: string } => {
    try {
      return { dependencies: dependencyCheck() };
    } catch (error) {
      if (error instanceof UnownedRouteError) return { dependencies: [...error.dependencies], unowned: error.message };
      throw error;
    }
  };

  const requestedPaths = requestedFilePaths([input.title, input.plan ?? ""].join("\\n"));
  for (let attempt = 0; attempt < MAX_GENERATION_ATTEMPTS; attempt += 1) {
    const n = attempt + 1;
    try {
      const adapter = resolveStackAdapter(input.stack, input.checkout);
      const request = {
        message: engineerPrompt({
          team: input.team,
          title: input.title,
          ...(input.plan === undefined || input.plan.trim() === "" ? {} : { plan: input.plan }),
          ...(input.requirements === undefined || input.requirements.trim() === ""
            ? {}
            : { requirements: input.requirements }),
          repoContext: generationContext(input.checkout),
          issues: input.issues ?? "",
          ...(charterText === "" && productNameReminder === ""
            ? {}
            : { charter: [charterText, productNameReminder].filter((part) => part !== "").join("\n") }),
          stack: adapter.id,
          checkout: input.checkout,
          contracts: [input.contracts ?? "", siblingContracts].filter((part) => part.trim() !== "").join("\n\n"),
          dependencyRule,
          ...(repair === undefined ? {} : { repair }),
        }),
        maxTokens: 16384,
        timeoutMs: 90_000,
      };
      const completion =
        input.provider.completeDetailed === undefined
          ? { text: await input.provider.complete(request) }
          : await input.provider.completeDetailed(request);
      const reply = completion.text;
      let manifest: FileManifest;
      try {
        manifest = parseManifest(reply);
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "Fix: the model reply did not match the file manifest schema.";
        let unclosedPath: string | undefined;
        if (reply.includes("<<<FILE:")) {
          const partial = extractCompletedDelimitedFiles(reply);
          unclosedPath = partial.unclosedPath;
          if (partial.files.length > 0) {
            const partialProblems = scaffoldManifestProblems(input.checkout, partial.files, originalPackage);
            if (partialProblems.length === 0) {
              for (const file of partial.files) rememberOriginal(input.checkout, file.path, originals);
              for (const file of partial.files) {
                const target = join(input.checkout, file.path);
                mkdirSync(dirname(target), { recursive: true });
                writeFileSync(target, file.content.endsWith("\n") ? file.content : `${file.content}\n`);
                written.add(file.path);
              }
            }
          }
        }
        lastError = parseFailureDetail(message, reply, completion.stopReason ?? "");
        notes.push(`Attempt ${n}/${MAX_GENERATION_ATTEMPTS} failed: ${capTestFailure(lastError, TEST_FAILURE_CAP)}`);
        repair = manifestRepairPrompt(lastError, writtenFiles(), unclosedPath);
        continue;
      }
      const scaffoldProblems = scaffoldManifestProblems(input.checkout, manifest.files, originalPackage);
      if (scaffoldProblems.length > 0) {
        restoreProtectedScaffold(input.checkout, manifest.files, originals);
        throw new Error(scaffoldProblems[0] ?? "Fix: refused to write a protected scaffold file.");
      }
      for (const file of manifest.files) rememberOriginal(input.checkout, file.path, originals);
      writeManifest(input.checkout, manifest);
      for (const file of manifest.files) written.add(file.path);
      removeSupersededGeneratedTests(input.checkout, manifest.files, originals, written);
      const writtenAdapter = resolveStackAdapter(input.stack, input.checkout);
      rememberOriginal(input.checkout, ".gitignore", originals);
      ensureNodeModulesIgnored(input.checkout);
      const writtenNow = writtenFiles();
      const writtenContext = writtenNow.map((path) => ({ path, content: "" }));
      const syntax = checkWrittenJavaScript(input.checkout, writtenNow);
      if (!syntax.ok) {
        lastError = `Fix: JavaScript syntax check failed.\n${capTestFailure(syntax.out, TEST_FAILURE_CAP)}`;
        notes.push(`Attempt ${n}/${MAX_GENERATION_ATTEMPTS} failed: ${capTestFailure(lastError, TEST_FAILURE_CAP)}`);
        repair = testRepairPrompt(syntax.out, failingFileContext(input.checkout, [{ path: syntax.file, content: "" }]), writtenFiles());
        continue;
      }
      ensureTurborepoTestSetup(input.checkout);
      const dockerProblems = productDockerProblems(input.checkout, manifest.dockerfilePath);
      if (dockerProblems.length > 0 || !dockerfileValid(input.checkout, manifest.dockerfilePath)) {
        throw new Error(dockerProblems[0] ?? `Fix: ${manifest.dockerfilePath} is missing or is not a valid Dockerfile.`);
      }
      if (!checkoutHasAutomatedTests(input.checkout, writtenNow)) {
        throw new Error("Fix: add automated tests for the product.");
      }
      const changedNow = changedSinceSnapshot(input.checkout, baseline);
      const emptyProblems = emptyDeliveryProblems(input.checkout);
      const contractProblems = [...siblingContractProblems(input.checkout), ...pathOwnershipProblems(input.checkout, undefined, input.team)];
      const checked = checkDependencies();
      const dependencies = checked.dependencies;
      if (checked.unowned !== undefined) {
        recordDependencies(input.checkout, input.dataDir, dependencies);
        lastError = [...emptyProblems, ...contractProblems, checked.unowned, ...dependencies.map((item) => item.message)].join("\n");
        notes.push("Attempt " + String(n) + "/" + String(MAX_GENERATION_ATTEMPTS) + " failed: " + lastError);
        break;
      }
      if (dependencies.length > 0) {
        recordDependencies(input.checkout, input.dataDir, dependencies);
        lastError = [...emptyProblems, ...contractProblems, ...dependencies.map((item) => item.message)].join("\n");
        notes.push("Attempt " + String(n) + "/" + String(MAX_GENERATION_ATTEMPTS) + " failed: " + lastError);
        break;
      }
      if (emptyProblems.length > 0 || contractProblems.length > 0) {
        lastError = [...emptyProblems, ...contractProblems].join("\n");
        notes.push("Attempt " + String(n) + "/" + String(MAX_GENERATION_ATTEMPTS) + " failed: " + lastError);
        repair = otherRepairPrompt(lastError, writtenFiles());
        continue;
      }
      if (process.env.TRIO_REFACTOR_ONLY !== "1" && changedNow.some((path) => isProductSourcePath(path)) && !changedNow.some((path) => isAutomatedTestPath(path))) {
        lastError =
          "Fix: product source changed without adding or updating an automated test under tests/. Add or update a runtime automated test that covers the changed behaviour.";
        notes.push(`Attempt ${n}/${MAX_GENERATION_ATTEMPTS} failed: ${capTestFailure(lastError, TEST_FAILURE_CAP)}`);
        repair = otherRepairPrompt(lastError, writtenFiles());
        continue;
      }
      const missingRequested = requestedPaths.filter((path) => !existsSync(join(input.checkout, path)));
      if (missingRequested.length > 0) {
        lastError = missingRequested.map((path) => `Fix: requested file ${path} is missing`).join("\n");
        notes.push(`Attempt ${n}/${MAX_GENERATION_ATTEMPTS} failed: ${capTestFailure(lastError, TEST_FAILURE_CAP)}`);
        repair = otherRepairPrompt(lastError, writtenFiles());
        continue;
      }
      const reported = generatedTestProblems(input.checkout);
      const hygiene = writtenAdapter.skipNodeHygiene
        ? reported.filter(
            (problem) =>
              problem.includes("must not load TypeScript source") ||
              problem.includes("runs a nested build") ||
              problem.includes("hardcodes port 3002") ||
              problem.includes("reads application source") ||
              problem.includes("only reads source files"),
          )
        : reported;
      if (hygiene.length > 0) {
        lastError = hygiene.join("\n");
        notes.push(`Attempt ${n}/${MAX_GENERATION_ATTEMPTS} failed: ${capTestFailure(lastError, TEST_FAILURE_CAP)}`);
        repair = testRepairPrompt(lastError, failingFileContext(input.checkout, writtenContext), writtenFiles());
        continue;
      }
      const tested = runTests(input.checkout, manifest.testCommand);
      if (!tested.ok) {
        lastError = `Fix: automated tests failed.\n${capTestFailure(tested.out, TEST_FAILURE_CAP)}`;
        notes.push(`Attempt ${n}/${MAX_GENERATION_ATTEMPTS} failed: ${capTestFailure(lastError, TEST_FAILURE_CAP)}`);
        repair = testRepairPrompt(tested.out, failingFileContext(input.checkout, writtenContext), writtenFiles());
        continue;
      }
      if (manifest.testCommand.trim() !== "npm test" && existsSync(join(input.checkout, "package.json"))) {
        const npmTest = runTests(input.checkout, "npm test");
        if (!npmTest.ok) {
          lastError = `Fix: automated tests failed.\n${capTestFailure(npmTest.out, TEST_FAILURE_CAP)}`;
          notes.push(`Attempt ${n}/${MAX_GENERATION_ATTEMPTS} failed: ${capTestFailure(lastError, TEST_FAILURE_CAP)}`);
          repair = testRepairPrompt(npmTest.out, failingFileContext(input.checkout, writtenContext), writtenFiles());
          continue;
        }
      }
      for (const path of [
        "scripts/trio-product-gate.mjs",
        ".github/workflows/trio-product-gate.yml",
        "package.json",
        ".trio/charter.json",
      ]) {
        rememberOriginal(input.checkout, path, originals);
      }
      const attached = attachProductGate(input.checkout, charterHints, writtenAdapter.id);
      for (const file of attached) written.add(file);
      const verified = await verifyGeneratedProduct({
        root: input.checkout,
        title: input.title,
        issues: input.issues ?? "",
        team: input.team,
      });
      if (!verified.ok) {
        lastError = verified.out;
        notes.push(`Attempt ${n}/${MAX_GENERATION_ATTEMPTS} failed: ${capTestFailure(lastError, TEST_FAILURE_CAP)}`);
        repair = testRepairPrompt(verified.out, failingFileContext(input.checkout, writtenContext), writtenFiles());
        continue;
      }
      notes.push(`Attempt ${n}/${MAX_GENERATION_ATTEMPTS} succeeded.`);
      return {
        ok: true,
        unavailable: false,
        detail: `${notes.join("\n")}\n${tested.out.slice(0, 500) || "Automated tests passed."}\n${verified.out}`,
        summary: manifest.summary,
        files: writtenFiles(),
        testOutput: `${tested.out}\n${verified.out}`,
      };
    } catch (error) {
      lastError = error instanceof Error ? error.message : "Fix: code generation failed.";
      if (credentialsUnavailable(error) && repair === undefined) {
        return failGeneration({ ok: false, unavailable: true, detail: lastError, summary: "", files: [], testOutput: lastError });
      }
      notes.push(`Attempt ${n}/${MAX_GENERATION_ATTEMPTS} failed: ${capText(lastError, 500)}`);
      repair = isManifestFailure(lastError) ? manifestRepairPrompt(lastError, writtenFiles()) : otherRepairPrompt(lastError, writtenFiles());
    }
  }
  return failGeneration({
    ok: false,
    unavailable: false,
    detail: `${notes.join("\n")}\n${lastError}`,
    summary: "",
    files: writtenFiles(),
    testOutput: lastError,
  });
}
