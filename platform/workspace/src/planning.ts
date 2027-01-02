import { requestedFilePaths } from "./generate.ts";
import { acceptancePlanFromGoal } from "./acceptance-ids.ts";
import { formatTypedCriteriaForBuilder, typedCriteriaFromGoal } from "./typed-acceptance.ts";
import { acceptanceCriteria } from "./intent.ts";
import { formatRepoIndex, type RepoIndex } from "./repo-index.ts";

export type MemoryHint = {
  readonly type: string;
  readonly title: string;
  readonly content: string;
};

export type EngineeringBrief = {
  readonly humanGoal: string;
  readonly briefText: string;
  readonly files: readonly string[];
  readonly contracts: readonly string[];
  readonly criteria: readonly string[];
  readonly acceptance: import("./acceptance-ids.ts").AcceptancePlan;
};

function words(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 3);
}

function scorePath(path: string, asked: readonly string[]): number {
  const hay = path.toLowerCase();
  let score = 0;
  for (const word of asked) {
    if (hay.includes(word)) score += 3;
  }
  if (/(^|\/)(server|app|index|main)\.(?:js|ts|mjs)$/.test(hay)) score += 2;
  if (/\.(?:html|css)$/.test(hay)) score += 2;
  if (/(?:^|\/)tests?\//.test(hay) || /\.test\./.test(hay)) score += 1;
  return score;
}

function isBuildArtefact(path: string): boolean {
  const rel = path.replaceAll("\\", "/");
  if (/\.tsbuildinfo$/i.test(rel)) return true;
  return /(^|\/)(?:\.next|dist|build|out|coverage|node_modules)(?:\/|$)/.test(rel);
}

function pickFiles(index: RepoIndex, request: string): string[] {
  const asked = words(request);
  const existing = index.files.filter((file) => !isBuildArtefact(file));
  const ranked = [...existing]
    .map((file) => ({ file, score: scorePath(file, asked) }))
    .filter((item) => item.score > 0)
    .sort((left, right) => right.score - left.score || left.file.localeCompare(right.file));
  const picked = ranked.slice(0, 8).map((item) => item.file);
  for (const fallback of ["server.js", "public/index.html", "package.json", ...index.tests, ...index.components]) {
    if (existing.includes(fallback) && !picked.includes(fallback)) picked.push(fallback);
  }
  const requested = requestedFilePaths(request).filter((path) => !isBuildArtefact(path));
  const merged = [...requested];
  for (const file of picked) {
    if (!merged.includes(file)) merged.push(file);
  }
  return merged.slice(0, 10);
}

export function testRunnerGuidance(testScript: string | undefined): string | undefined {
  if (testScript === undefined || testScript.trim() === "") return undefined;
  const script = testScript.trim();
  if (/\bnode\s+--test\b/i.test(script)) {
    return `Test runner: ${script} (Node 22 built-in node:test, node:assert/strict, and global fetch; do NOT propose Jest, Vitest, or React Testing Library).`;
  }
  return `Test runner: ${script}.`;
}

function pickContracts(index: RepoIndex, request: string): string[] {
  const asked = words(request);
  const routes = index.routes.filter((route) => asked.some((word) => route.toLowerCase().includes(word)) || asked.length === 0);
  const chosen = (routes.length > 0 ? routes : index.routes).slice(0, 8);
  return [...chosen, ...index.schemas.slice(0, 4)];
}

export function draftEngineeringBrief(input: {
  readonly request: string;
  readonly index: RepoIndex;
  readonly memory?: readonly MemoryHint[];
}): EngineeringBrief {
  const humanGoal = input.request.trim();
  const files = pickFiles(input.index, humanGoal);
  const contracts = pickContracts(input.index, humanGoal);
  const criteria = [
    `The change fulfills this human goal: ${humanGoal.slice(0, 180)}`,
    files.length === 0
      ? "Discover the current repository structure before editing, then keep existing behaviour working."
      : `Edit the existing files that already own this behaviour: ${files.slice(0, 6).join(", ")}.`,
    contracts.length === 0
      ? "Keep current routes and contracts working while adding the requested behaviour."
      : `Preserve and extend these contracts: ${contracts.slice(0, 6).join(", ")}.`,
    input.index.testScript !== undefined && /\bnode\s+--test\b/i.test(input.index.testScript)
      ? `Automated tests use ${input.index.testScript} with Node 22 global fetch (never Jest or React Testing Library) and keep earlier tests passing.`
      : "Automated tests cover the new behaviour and keep earlier tests passing.",
    ...acceptanceCriteria(humanGoal).slice(1, 4),
  ];
  const runnerLine = testRunnerGuidance(input.index.testScript);
  const memoryLines = (input.memory ?? [])
    .filter((node) => node.content.trim() !== "" && node.content.trim().toLowerCase() !== "unset")
    .slice(0, 8)
    .map((node) => `- [${node.type}] ${node.title}: ${node.content}`);
  const briefText = [
    `Human goal: ${humanGoal}`,
    "Chief of Staff plan:",
    files.length === 0
      ? "Inspect the target repository, then implement the requested behaviour without wiping existing work."
      : `Work in ${files.join(", ")}.`,
    contracts.length === 0 ? "No existing routes or schemas were indexed." : `Affected contracts: ${contracts.join(", ")}.`,
    ...(runnerLine === undefined ? [] : [runnerLine]),
    "Acceptance:",
    ...criteria.map((item) => `- ${item}`),
    memoryLines.length === 0 ? "Active workspace memory: none" : `Active workspace memory:\n${memoryLines.join("\n")}`,
    "Repository index:",
    formatRepoIndex(input.index),
  ].join("\n");
  const acceptance = acceptancePlanFromGoal(humanGoal, criteria);
  const briefWithIds = briefText + "\n" + formatTypedCriteriaForBuilder(typedCriteriaFromGoal(humanGoal));
  return { humanGoal, briefText: briefWithIds, files, contracts, criteria, acceptance };
}
