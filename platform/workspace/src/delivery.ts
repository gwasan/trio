import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import type { ModelProvider } from "../../model-provider/src/index.ts";
import { apiContractPrompt, recordApiContracts } from "./api-contract.ts";
import { checkoutPath, resolveDeliveryPathOwnership } from "./config.ts";
import { ownershipOverlapProblems, pathOwnershipProblems, type PathOwnershipConfig } from "./path-ownership.ts";
import { productCheckoutPath, writeProductLockfile } from "./generate-products.ts";
import { checkoutHasAutomatedTests, ensureNodeModulesIgnored, generateProduct } from "./generate.ts";
import { typedCriteriaFromGoal, typedCriterionProblems } from "./typed-acceptance.ts";
import { browserAppsInScope, type BrowserScope } from "./journey-match.ts";
import { closeDeliveryWithReason, markDeliveryMerged, overlappingDeliveryProblem, readDeliveryGoals, recordOpenDelivery } from "./delivery-overlap.ts";
import { recordLoopHealthOutcome } from "./loop-health.ts";
import { refreshRepoMemory } from "./memory-refresh.ts";
import { committedBuildArtefactProblems, productDockerfileProblems, productGateIntegrityProblems } from "./product-gate.ts";
import { deployableApps, monorepoDockerfileProblems } from "./monorepo-apps.ts";
import { emptyDeliveryProblems, isDeliveryMetadataPath } from "./sibling-contracts.ts";
import type { TargetRepo } from "./schema.ts";
import { openWorkspaceMemory } from "../../team-store/src/workspace-memory.ts";

export type DeliveryMode = "github" | "local";

export type EngineerResult = {
  readonly mode: DeliveryMode;
  readonly issueUrl: string;
  readonly pullUrl: string;
  readonly branch: string;
  readonly commit: string;
  readonly checks: readonly { name: string; ok: boolean; detail: string }[];
};

const FILLER_SENTENCE =
  /^(?:thanks|thank you|great|sounds good|that sounds right|sounds right|that works for me|works for me|that works|looks good|looks right|go ahead|let'?s do that|approved|sure|okay|ok|yes|yep|yeah|perfect|awesome|cool|got it|alright|all right|love that|great[,.]?\s+let'?s proceed|let'?s proceed|let'?s go ahead)(?:[.!]+)?$/i;

const CONVERSATIONAL_LEAD =
  /^(?:thanks|thank you|great|sounds good|that sounds right|sounds right|that works for me|works for me|that works|looks good|looks right|go ahead|let'?s do that|approved|sure|okay|ok|yes|yep|yeah|perfect|awesome|cool|got it|alright|all right|love that)(?:[,.!]+|\s+)+/i;

const TECHNICAL_MARK =
  /\b(?:get|post|put|patch|delete)\b|\/[a-z0-9._~!$&'()*+,;=:@%/-]+|\?[a-z0-9_]+=|\b(?:endpoint|route|query|param|api|search|lookup)\b/i;

const APPROVAL_LEAD_IN =
  /\b(?:sounds right|sounds good|looks good|looks right|works for me|go ahead|let'?s do that|let'?s go with(?: that| this| it)?|i approve|approved)\b/i;

const OPTION_APPROVAL =
  /\b(?:option|plan|approach|choice)\b.+\b(?:sounds|looks)\s+(?:right|good)\b/i;

const GREETING_SENTENCE =
  /^(?:hi|hello|hey|good morning|morning)(?:\s*,)?(?:\s+(?:there|team|folks|everyone|all|[a-z][\w'-]*(?:\s+team)?))?[.!]*$/i;

const DANGLING_TITLE_WORD = /^(?:in|for|to|of|with|on|at|by|from|and|or|the|a|an)$/i;

function clipTitle(title: string): string {
  let value = title.replace(/\s+/g, " ").trim();
  if (value.length <= 80) return value;
  let cut = value.slice(0, 80);
  const space = cut.lastIndexOf(" ");
  if (space > 0) cut = cut.slice(0, space);
  cut = cut.replace(/[.,;:!?-]+$/g, "").trim();
  const words = cut.split(" ").filter((word) => word !== "");
  while (words.length > 1 && DANGLING_TITLE_WORD.test(words[words.length - 1] ?? "")) {
    words.pop();
  }
  return words.join(" ");
}

function isGreetingSentence(text: string): boolean {
  const value = text.replace(/\s+/g, " ").trim();
  if (value === "") return false;
  return GREETING_SENTENCE.test(value);
}

function sentences(text: string): string[] {
  return text
    .replace(/\s+/g, " ")
    .trim()
    .split(/(?<=[.!?])\s+/)
    .map((part) => part.trim())
    .filter((part) => part !== "");
}

function stripConversationalLead(text: string): string {
  let value = text.replace(/\s+/g, " ").trim();
  for (let step = 0; step < 8; step += 1) {
    const next = value
      .replace(CONVERSATIONAL_LEAD, "")
      .replace(/^(?:that sounds right|sounds right|that works|let'?s proceed|let'?s go ahead)(?:[,.!]+|\s+)*/i, "")
      .replace(/^(?:please\s+)?(?:can you\s+)?open the github issue(?:\s+and put together a grounded plan)?(?:\s+for)?\s*/i, "")
      .replace(/^(?:please\s+)?put together a grounded plan[.!]?\s*/i, "")
      .replace(/^can you open the github issue and put together a grounded plan[?]?\s*/i, "")
      .trim();
    if (next === value) break;
    value = next;
  }
  return value.replace(/[?]+$/, "").trim();
}

function isApprovalLeadIn(text: string): boolean {
  const value = text.replace(/\s+/g, " ").trim();
  if (value === "") return false;
  const bare = value.replace(/[.!?]+$/g, "").trim();
  if (bare !== "" && !TECHNICAL_MARK.test(bare) && (FILLER_SENTENCE.test(bare) || APPROVAL_LEAD_IN.test(bare) || OPTION_APPROVAL.test(bare))) {
    return true;
  }
  const cleaned = stripConversationalLead(value).replace(/[.!?]+$/g, "").trim();
  const candidate = cleaned === "" ? bare : cleaned;
  if (candidate === "") return true;
  if (TECHNICAL_MARK.test(candidate)) return false;
  if (FILLER_SENTENCE.test(candidate)) return true;
  return APPROVAL_LEAD_IN.test(candidate) || OPTION_APPROVAL.test(candidate);
}

export function isConversationalTurn(text: string): boolean {
  const cleaned = stripConversationalLead(text).replace(/[.!]+$/g, "").trim();
  if (cleaned === "" || FILLER_SENTENCE.test(cleaned) || FILLER_SENTENCE.test(text.trim())) return true;
  if (/^(?:please\s+)?(?:can you\s+)?open the github issue/i.test(cleaned) && !TECHNICAL_MARK.test(cleaned)) return true;
  if (!TECHNICAL_MARK.test(cleaned) && isApprovalLeadIn(text)) return true;
  return false;
}

function conversationalTitle(text: string): boolean {
  const value = text.replace(/\s+/g, " ").trim();
  if (value === "") return true;
  if (FILLER_SENTENCE.test(value) || isGreetingSentence(value) || isConversationalTurn(value) || isApprovalLeadIn(value)) return true;
  return /^(?:that sounds right|sounds good|sounds right|let'?s proceed|great,? let'?s proceed)$/i.test(value);
}

function boilerplatePlanLine(text: string): boolean {
  const value = text.replace(/^-+\s*/, "").replace(/\s+/g, " ").trim();
  if (value === "") return true;
  if (/^(?:chief of staff plan|acceptance(?: criteria)?|repository index|active workspace memory)\s*:/i.test(value)) {
    return true;
  }
  return /^(?:discover the current repository structure|inspect the target repository|the change fulfills this(?: human)? goal|the change matches this request|run the repository'?s|keep existing behaviour working|keep current routes and contracts working|automated tests cover|edit the existing files that already own this behaviour|preserve and extend these contracts|work in |affected contracts:|no existing routes or schemas|the product is locally runnable|the change follows inverse pyramid|a working dockerfile|automated checks pass|quality assurance records|chief of staff plan:?$|acceptance(?: criteria)?:?$|repository index:?$|active workspace memory)/i.test(
    value,
  );
}

function stripPlanRequestPhrasing(text: string): string {
  let value = text.replace(/\s+/g, " ").trim();
  value = value
    .replace(
      /^(?:please\s+)?(?:(?:can|could|would)\s+you\s+(?:please\s+)?)?(?:please\s+)?(?:(?:show|give)\s+me\s+|(?:put|show|open|share|send|post|display|write|draft)\s+(?:up\s+)?)(?:the\s+)?plan\s+for\s+(?:the\s+)?/i,
      "",
    )
    .replace(
      /(?:\s+up)?\s+so(?:\s+that)?\s+i\s+can\s+(?:approve|review|look(?:\s+over)?|check|see|read)(?:\s+(?:it|this|that|them))?[.!?]*$/i,
      "",
    )
    .replace(/[.!?]+$/, "")
    .trim();
  if (value !== "" && /^[a-z]/.test(value)) return `${value[0]?.toUpperCase() ?? ""}${value.slice(1)}`;
  return value;
}

function usefulTitle(text: string): string {
  for (const sentence of sentences(text)) {
    if (FILLER_SENTENCE.test(sentence) || isGreetingSentence(sentence) || conversationalTitle(sentence) || isApprovalLeadIn(sentence) || boilerplatePlanLine(sentence)) continue;
    if (/^(?:can you|please) open the github issue/i.test(sentence) && stripConversationalLead(sentence) === sentence) continue;
    const cleaned = stripPlanRequestPhrasing(stripConversationalLead(sentence).replace(/[.]+$/, "").trim());
    if (cleaned === "" || FILLER_SENTENCE.test(cleaned) || isGreetingSentence(cleaned) || conversationalTitle(cleaned) || isApprovalLeadIn(cleaned) || boilerplatePlanLine(cleaned)) continue;
    if (/^(?:human goal|chief of staff plan|acceptance(?: criteria)?|repository index|active workspace memory)\s*:?\s*$/i.test(cleaned)) {
      continue;
    }
    if (/^human goal:/i.test(cleaned)) {
      const nested = usefulTitle(cleaned.replace(/^human goal:\s*/i, ""));
      if (nested !== "") return nested;
      continue;
    }
    if (/^chief of staff plan:/i.test(cleaned)) {
      const nested = usefulTitle(cleaned.replace(/^chief of staff plan:\s*/i, ""));
      if (nested !== "") return nested;
      continue;
    }
    return cleaned;
  }
  const leftover = stripPlanRequestPhrasing(stripConversationalLead(text).replace(/[.]+$/, "").trim());
  if (leftover === "" || isGreetingSentence(leftover) || conversationalTitle(leftover) || isApprovalLeadIn(leftover) || boilerplatePlanLine(leftover)) return "";
  if (/^(?:human goal|chief of staff plan|acceptance(?: criteria)?|repository index|active workspace memory)\s*:/i.test(leftover)) {
    return "";
  }
  return leftover;
}

function planTitle(plan: string): string {
  const lines = plan
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  for (const line of lines) {
    const titled = /^(?:title|feature|summary)\s*:\s*(.+)$/i.exec(line);
    if (titled?.[1] === undefined) continue;
    const cleaned = usefulTitle(titled[1]);
    if (cleaned !== "" && !conversationalTitle(cleaned)) return cleaned;
  }
  const planHeader = lines.findIndex((line) => /^chief of staff plan:?$/i.test(line));
  if (planHeader >= 0) {
    for (const line of lines.slice(planHeader + 1)) {
      if (/^(?:acceptance(?: criteria)?|repository index|active workspace memory|human goal)\s*:/i.test(line)) break;
      if (boilerplatePlanLine(line) || /^work in /i.test(line) || /^inspect the target repository/i.test(line)) continue;
      if (/^affected contracts:/i.test(line) || /^no existing routes/i.test(line)) continue;
      const cleaned = usefulTitle(line);
      if (cleaned !== "" && !conversationalTitle(cleaned) && !boilerplatePlanLine(cleaned)) return cleaned;
    }
  }
  const acceptanceHeader = lines.findIndex((line) => /^acceptance(?: criteria)?:?$/i.test(line) || /^acceptance:/i.test(line));
  if (acceptanceHeader >= 0) {
    const header = lines[acceptanceHeader] ?? "";
    const inline = header.replace(/^acceptance(?: criteria)?:\s*/i, "").trim();
    if (inline !== "" && !/^acceptance(?: criteria)?:?$/i.test(header)) {
      const cleaned = usefulTitle(inline.replace(/^-+\s*/, ""));
      if (cleaned !== "" && !conversationalTitle(cleaned)) return cleaned;
    }
    for (const line of lines.slice(acceptanceHeader + 1)) {
      if (line === "") continue;
      if (/^[A-Z][\w ]+:$/.test(line)) break;
      if (boilerplatePlanLine(line)) continue;
      const cleaned = usefulTitle(line.replace(/^-+\s*/, ""));
      if (cleaned !== "" && !conversationalTitle(cleaned) && !boilerplatePlanLine(cleaned)) return cleaned;
    }
  }
  const collapsed = plan.replace(/\s+/g, " ").trim();
  if (collapsed !== "" && !/^human goal:/i.test(collapsed) && lines.length <= 2) {
    const cleaned = usefulTitle(collapsed);
    if (cleaned !== "" && !/^acceptance:/i.test(cleaned) && !conversationalTitle(cleaned) && !boilerplatePlanLine(cleaned)) {
      return cleaned;
    }
  }
  const human = lines.find((line) => /^human goal:/i.test(line));
  if (human !== undefined) {
    const cleaned = usefulTitle(human.replace(/^human goal:\s*/i, ""));
    if (cleaned !== "" && !conversationalTitle(cleaned)) return cleaned;
  }
  const fallback = usefulTitle(plan);
  return conversationalTitle(fallback) || boilerplatePlanLine(fallback) ? "" : fallback;
}

export function githubIssueTitle(humanGoal: string, plan = ""): string {
  const fromPlan = plan.trim() === "" ? "" : planTitle(plan);
  const fromGoal = usefulTitle(humanGoal);
  const usable = (value: string): boolean => value !== "" && !conversationalTitle(value) && !boilerplatePlanLine(value);
  let title = usable(fromPlan) ? fromPlan : fromGoal;
  if (!usable(title)) title = fromGoal;
  if (!usable(title)) title = fromPlan;
  title = clipTitle(title);
  return usable(title) ? title : "Approved plan";
}

export function featureRequirementTurns(turns: readonly string[]): string {
  const kept: string[] = [];
  for (const turn of turns) {
    const text = turn.replace(/\s+/g, " ").trim();
    if (text === "") continue;
    if (isConversationalTurn(text) && !TECHNICAL_MARK.test(text)) continue;
    if (!kept.includes(text)) kept.push(text);
  }
  return kept.join("\n").slice(0, 4000);
}

function acceptanceLines(plan: string, humanGoal: string): string[] {
  const lines = plan.split("\n").map((line) => line.trim());
  const start = lines.findIndex((line) => /^acceptance(?: criteria)?:?$/i.test(line) || /^acceptance:/i.test(line));
  if (start >= 0) {
    const collected: string[] = [];
    const header = lines[start] ?? "";
    const inline = header.replace(/^acceptance(?: criteria)?:\s*/i, "").trim();
    if (inline !== "" && !/^acceptance(?: criteria)?:?$/i.test(header)) collected.push(inline);
    for (const line of lines.slice(start + 1)) {
      if (line === "") {
        if (collected.length > 0) break;
        continue;
      }
      if (/^[A-Z][\w ]+:$/.test(line)) break;
      collected.push(line.replace(/^-+\s*/, ""));
    }
    if (collected.length > 0) return collected;
  }
  return [`The change fulfills this goal: ${humanGoal.replace(/\s+/g, " ").trim()}`];
}

export function githubIssueBody(input: {
  readonly team: string;
  readonly humanGoal: string;
  readonly plan: string;
  readonly repo: string;
}): string {
  return [
    "Goal:",
    input.humanGoal.trim(),
    "",
    "Acceptance Criteria:",
    ...acceptanceLines(input.plan, input.humanGoal).map((line) => `- ${line}`),
    "",
    "Target Repo:",
    input.repo,
    "",
    "Team:",
    input.team,
  ].join("\n");
}

function gitTracks(checkout: string, file: string): boolean {
  return run("git", ["-C", checkout, "ls-files", "--error-unmatch", file]).ok;
}

function regenerateLockfile(checkout: string): string | undefined {
  if (!existsSync(join(checkout, "pnpm-lock.yaml")) || !existsSync(join(checkout, "pnpm-workspace.yaml"))) return undefined;
  return writeProductLockfile(checkout);
}

export function preserveFastForwardHistory(checkout: string, branch: string): { readonly ok: boolean; readonly detail: string } {
  const remoteRef = `origin/${branch}`;
  const published = run("git", ["-C", checkout, "rev-parse", "--verify", "--quiet", remoteRef]);
  if (!published.ok) return { ok: true, detail: "" };
  const ancestor = run("git", ["-C", checkout, "merge-base", "--is-ancestor", remoteRef, "HEAD"]);
  if (ancestor.ok) return { ok: true, detail: "" };
  const reset = run("git", ["-C", checkout, "reset", "--soft", remoteRef]);
  return reset.ok
    ? { ok: true, detail: `Re-parented diverged ${branch} onto ${remoteRef} without force-push.` }
    : { ok: false, detail: reset.out || `Fix: unable to re-parent ${branch} onto ${remoteRef}.` };
}

function stageDeliveryFiles(checkout: string): void {
  ensureNodeModulesIgnored(checkout);
  const strayLock = existsSync(join(checkout, "package-lock.json")) && !gitTracks(checkout, "package-lock.json");
  run("git", ["-C", checkout, "add", "-A"]);
  const artefacts = run("git", ["-C", checkout, "ls-files", "--cached"]).out.split("\n").map((line) => line.trim()).filter((rel) => /\.tsbuildinfo$/i.test(rel) || /(?:^|\/)\.next\//.test(rel));
  if (artefacts.length > 0) {
    run("git", ["-C", checkout, "rm", "-r", "-q", "--cached", "--ignore-unmatch", "--", ...artefacts]);
  }
  if (!strayLock) return;
  run("git", ["-C", checkout, "reset", "-q", "HEAD", "--", "package-lock.json"]);
  unlinkSync(join(checkout, "package-lock.json"));
}

function isPullRequestUrl(url: string): boolean {
  return /^https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/pull\/\d+$/.test(url);
}

function parsePullRequestUrl(url: string): { owner: string; repo: string; number: string } | undefined {
  const match = /^https:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)$/.exec(url.trim());
  if (match?.[1] === undefined || match[2] === undefined || match[3] === undefined) return undefined;
  return { owner: match[1], repo: match[2], number: match[3] };
}

function issueNumberFromUrl(url: string): string {
  return /\/issues\/(\d+)(?:$|[?#])/.exec(url.trim())?.[1] ?? "";
}

function isGitSha(value: string): boolean {
  return /^[0-9a-f]{40}$/.test(value);
}

export function buildPullRequestBody(input: {
  readonly team: string;
  readonly humanGoal: string;
  readonly plan: string;
  readonly engineerSummary?: string;
  readonly files?: readonly string[];
  readonly testOutput?: string;
  readonly issueUrl: string;
  readonly checks?: readonly { name: string; ok: boolean; detail: string }[];
}): string {
  const issueNumber = issueNumberFromUrl(input.issueUrl);
  return [
    `Team ${input.team} delivery`,
    "",
    "Human goal:",
    input.humanGoal,
    "",
    "Chief of Staff plan:",
    input.plan,
    "",
    `Issue: ${input.issueUrl}`,
    issueNumber === "" ? "" : `Closes #${issueNumber}`,
    input.engineerSummary === undefined || input.engineerSummary === "" ? "" : `Engineer summary: ${input.engineerSummary}`,
    input.files === undefined || input.files.length === 0 ? "" : `Files:\n${input.files.map((file) => `- ${file}`).join("\n")}`,
    "Verification:",
    input.testOutput === undefined || input.testOutput === "" ? "" : input.testOutput.slice(0, 1500),
    ...(input.checks ?? []).map((check) => `- ${check.name}: ${check.ok ? "pass" : "fail"} ${check.detail}`.trim()),
  ]
    .filter((line) => line !== "")
    .join("\n");
}

export type QaResult = {
  readonly verdict: "pass" | "fail" | "stub";
  readonly evidence: readonly { name: string; status: number; assertion: string; ok: boolean }[];
};

function token(): string | undefined {
  const value = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;
  return value !== undefined && value !== "" ? value : undefined;
}

export type MergePullRequestResult =
  | { readonly ok: true; readonly sha: string }
  | { readonly ok: false; readonly error: string };

function githubErrorMessage(status: number, text: string): string {
  try {
    const parsed = JSON.parse(text) as { message?: unknown };
    if (typeof parsed.message === "string" && parsed.message.trim() !== "") return parsed.message.trim();
  } catch {
    const trimmed = text.trim();
    if (trimmed !== "") return trimmed;
  }
  const trimmed = text.trim();
  return trimmed === "" ? `GitHub merge failed with status ${status}.` : trimmed;
}

export async function mergePullRequest(input: {
  readonly pullUrl: string;
  readonly title?: string;
  readonly teamDir?: string;
}): Promise<MergePullRequestResult> {
  const parsed = parsePullRequestUrl(input.pullUrl);
  if (parsed === undefined) return { ok: false, error: "Fix: the pull request URL is missing." };
  const auth = token();
  if (auth === undefined) return { ok: false, error: "Fix: GITHUB_TOKEN is missing." };
  const commitTitle = (input.title ?? "").replace(/\s+/g, " ").trim();
  try {
    const response = await fetch(
      `https://api.github.com/repos/${parsed.owner}/${parsed.repo}/pulls/${parsed.number}/merge`,
      {
        method: "PUT",
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${auth}`,
          "content-type": "application/json",
          "user-agent": "trio",
          "x-github-api-version": "2022-11-28",
        },
        body: JSON.stringify({
          merge_method: "squash",
          ...(commitTitle === "" ? {} : { commit_title: commitTitle }),
        }),
      },
    );
    const text = await response.text();
    if (!response.ok) return { ok: false, error: githubErrorMessage(response.status, text) };
    let sha = "";
    try {
      const payload = JSON.parse(text) as { sha?: unknown };
      if (typeof payload.sha === "string") sha = payload.sha;
    } catch {
      sha = "";
    }
    if (!isGitSha(sha)) {
      return { ok: false, error: text.trim() === "" ? "GitHub merge did not return a commit SHA." : text.trim() };
    }
    if (input.teamDir !== undefined) { markDeliveryMerged(input.teamDir, input.pullUrl); recordLoopHealthOutcome(input.teamDir, "merged"); }
    return { ok: true, sha };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "GitHub merge request failed." };
  }
}

export function deliveryMode(repos: readonly TargetRepo[]): DeliveryMode {
  if (process.env.TRIO_DELIVERY_MODE !== "github") return "local";
  if (token() === undefined) return "local";
  if (repos.length === 0) return "local";
  return "github";
}

function localId(team: string, title: string): string {
  return createHash("sha256").update(`${team}:${title}`).digest("hex").slice(0, 12);
}

function hasTestFile(root: string): boolean {
  return checkoutHasAutomatedTests(root);
}

function contractContext(dataDir: string | undefined): string {
  if (dataDir === undefined || dataDir === "") return "";
  const memory = openWorkspaceMemory({ dataDir });
  try {
    return apiContractPrompt(memory);
  } finally {
    memory.close();
  }
}

function recordContracts(
  dataDir: string | undefined,
  team: string,
  root: string,
  repo: TargetRepo | undefined,
  configuredRepos: readonly TargetRepo[] = repo === undefined ? [] : [repo],
): void {
  if (dataDir === undefined || dataDir === "") return;
  const memory = openWorkspaceMemory({ dataDir });
  try {
    recordApiContracts(memory, { root, team });
    refreshRepoMemory(memory, {
      team,
      targetRoot: root,
      targetRepos: repo === undefined ? [] : [repo],
      configuredRepos,
    });
  } finally {
    memory.close();
  }
}

function trioOwnedCheckout(root: string): boolean {
  if (existsSync(join(root, "trio.config.yaml"))) return true;
  return existsSync(join(root, "api", "package.json")) && existsSync(join(root, "web", "package.json"));
}

function productStandardChecks(root: string): { name: string; ok: boolean; detail: string }[] {
  const dockerProblems = deployableApps(root).length > 0 ? monorepoDockerfileProblems(root, productDockerfileProblems) : productDockerfileProblems(root, "Dockerfile");
  const dockerfile = dockerProblems.length === 0;
  const tests = hasTestFile(root);
  let local = dockerfile;
  const pkgFile = join(root, "package.json");
  if (existsSync(pkgFile)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgFile, "utf8")) as { scripts?: Record<string, string> };
      if (typeof pkg.scripts?.start === "string" || typeof pkg.scripts?.dev === "string" || typeof pkg.scripts?.test === "string") {
        local = true;
      }
    } catch {
      local = dockerfile;
    }
  }
  return [
    {
      name: "dockerfile",
      ok: dockerfile,
      detail: dockerfile ? "Target checkout has a Dockerfile." : (dockerProblems[0] ?? "Fix: add a working Dockerfile so the product can run locally."),
    },
    {
      name: "tests",
      ok: tests,
      detail: tests ? "Target checkout has automated tests." : "Fix: add automated tests for the product.",
    },
    {
      name: "local-run",
      ok: local,
      detail: local ? "Target checkout can run locally." : "Fix: make the product locally runnable with a start script or Dockerfile.",
    },
  ];
}

function run(command: string, args: readonly string[], timeout = 30_000): { ok: boolean; out: string } {
  const result = spawnSync(command, [...args], {
    encoding: "utf8",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    timeout,
  });
  const out = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
  return { ok: result.status === 0, out };
}

// gh reads GITHUB_TOKEN or GH_TOKEN on each call, so the token is never written into the checkout.
const CREDENTIAL = "credential.helper=!gh auth git-credential";

/** Leaves `dir` on `branch`, starting from the latest default branch or the published feature branch. */
function savedPartialWork(dir: string, branch: string): boolean {
  if (!existsSync(join(dir, ".git"))) return false;
  const local = run("git", ["-C", dir, "rev-parse", "--verify", "--quiet", "refs/heads/" + branch]);
  if (!local.ok) return false;
  const names = new Set<string>();
  for (const args of [["diff", "--name-only", "HEAD"], ["diff", "--name-only", "--cached"], ["ls-files", "--others", "--exclude-standard"]]) {
    for (const line of run("git", ["-C", dir, ...args]).out.split("\\n")) if (line.trim() !== "") names.add(line.trim());
  }
  for (const base of ["origin/main", "main"]) {
    const merge = run("git", ["-C", dir, "merge-base", base, branch]);
    if (!merge.ok) continue;
    for (const line of run("git", ["-C", dir, "diff", "--name-only", merge.out.trim() + ".." + branch]).out.split("\\n")) if (line.trim() !== "") names.add(line.trim());
    break;
  }
  return [...names].some((rel) => !isDeliveryMetadataPath(rel.replaceAll("\\", "/")));
}

function remoteBranchExists(dir: string, branch: string): boolean {
  return run("git", ["-C", dir, "rev-parse", "--verify", "--quiet", "origin/" + branch]).ok;
}

function localBranchExists(dir: string, branch: string): boolean {
  return run("git", ["-C", dir, "rev-parse", "--verify", "--quiet", "refs/heads/" + branch]).ok;
}

function unusedReplacementBranch(dir: string, branch: string): string {
  run("git", ["-C", dir, "fetch", "--prune", "origin", "+refs/heads/" + branch + "*:refs/remotes/origin/" + branch + "*"], 120_000);
  let n = 2;
  while (remoteBranchExists(dir, branch + "-" + String(n)) || localBranchExists(dir, branch + "-" + String(n))) n += 1;
  return branch + "-" + String(n);
}

function sameTaskBranch(original: string, candidate: string): boolean {
  if (candidate === original) return true;
  const prefix = original + "-";
  if (!candidate.startsWith(prefix)) return false;
  return /^[0-9]+$/.test(candidate.slice(prefix.length));
}

function publishedDeliveryIsClean(dir: string, branch: string): boolean {
  if (!remoteBranchExists(dir, branch) || !localBranchExists(dir, branch)) return false;
  const local = run("git", ["-C", dir, "rev-parse", "refs/heads/" + branch]).out.trim();
  const remote = run("git", ["-C", dir, "rev-parse", "origin/" + branch]).out.trim();
  if (local === "" || local !== remote) return false;
  const dirty = run("git", ["-C", dir, "status", "--porcelain", "--untracked-files=all"]).out.split("\n").map((line) => line.trim()).filter((line) => line !== "");
  return dirty.every((line) => isDeliveryMetadataPath(line.slice(3).replaceAll("\\", "/")));
}

function closeSupersededPullRequests(repo: TargetRepo, originalBranch: string, replacementBranch: string, replacementUrl: string): { ok: boolean; detail: string } {
  const listed = run("gh", ["pr", "list", "--repo", repo.repo, "--state", "open", "--limit", "100", "--json", "number,url,headRefName"]);
  if (!listed.ok) return { ok: false, detail: listed.out || "Fix: open pull requests could not be listed." };
  let pulls: { number?: unknown; url?: unknown; headRefName?: unknown }[] = [];
  try {
    const parsed = JSON.parse(listed.out) as unknown;
    if (Array.isArray(parsed)) pulls = parsed as { number?: unknown; url?: unknown; headRefName?: unknown }[];
  } catch {
    return { ok: false, detail: "Fix: open pull requests could not be read." };
  }
  const closed: string[] = [];
  for (const pull of pulls) {
    const head = typeof pull.headRefName === "string" ? pull.headRefName : "";
    const number = typeof pull.number === "number" ? String(pull.number) : "";
    const url = typeof pull.url === "string" ? pull.url : "";
    if (number === "" || head === replacementBranch || !sameTaskBranch(originalBranch, head)) continue;
    if (url !== "" && url === replacementUrl) continue;
    const comment = "Superseded by " + replacementUrl + ".";
    const closedPull = run("gh", ["pr", "close", number, "--repo", repo.repo, "--comment", comment]);
    if (!closedPull.ok) return { ok: false, detail: closedPull.out || "Fix: superseded pull request " + number + " could not be closed." };
    closed.push(url === "" ? number : url);
  }
  return { ok: true, detail: closed.length === 0 ? "No superseded open pull request." : "Closed superseded pull requests: " + closed.join(", ") };
}

function prepareCheckout(repo: TargetRepo, dir: string, branch: string): { ok: boolean; out: string; branch: string } {
  const url = `https://github.com/${repo.repo}.git`;
  mkdirSync(dirname(dir), { recursive: true });
  if (existsSync(join(dir, ".git"))) {
    const origin = run("git", ["-C", dir, "remote", "get-url", "origin"]);
    if (!origin.ok || !origin.out.includes(repo.repo)) rmSync(dir, { recursive: true, force: true });
  }
  const synced = existsSync(join(dir, ".git"))
    ? run("git", ["-C", dir, "fetch", "--prune", "origin", repo.defaultBranch], 120_000)
    : run("git", ["clone", "--no-single-branch", "-c", CREDENTIAL, url, dir], 120_000);
  if (!synced.ok) return { ...synced, branch };
  run("git", ["-C", dir, "fetch", "--prune", "origin", branch], 120_000);
  const published = run("git", ["-C", dir, "rev-parse", "--verify", "--quiet", `origin/${branch}`]);
  const resume = savedPartialWork(dir, branch) && !publishedDeliveryIsClean(dir, branch);
  if (!resume) {
    const cleaned = run("git", ["-C", dir, "reset", "--hard"]);
    if (!cleaned.ok) return { ...cleaned, branch };
    const swept = run("git", ["-C", dir, "clean", "-fd"]);
    if (!swept.ok) return { ...swept, branch };
  }
  const latest = run("git", ["-C", dir, "rev-parse", "--verify", "--quiet", `origin/${repo.defaultBranch}`]);
  if (!latest.ok) {
    const pulled = run("git", ["-C", dir, "pull", "--ff-only", "origin", repo.defaultBranch], 120_000);
    if (!pulled.ok) return { ...pulled, branch };
  }
  if (resume) {
    const kept = run("git", ["-C", dir, "checkout", "--force", branch]);
    if (!kept.ok) return { ...kept, branch };
    return { ok: true, out: "Resumed saved partial builder work on " + branch + ".", branch };
  }
  const deliveryBranch = published.ok ? unusedReplacementBranch(dir, branch) : branch;
  const base = `origin/${repo.defaultBranch}`;
  const checked = run("git", ["-C", dir, "checkout", "--force", "-B", deliveryBranch, base]);
  if (!checked.ok) return { ...checked, branch: deliveryBranch };
  const reset = run("git", ["-C", dir, "reset", "--hard", base]);
  if (!reset.ok) return { ...reset, branch: deliveryBranch };
  return { ...checked, branch: deliveryBranch };
}

function openHandoffIssues(repo: TargetRepo): string {
  try {
    const listed = run("gh", ["issue", "list", "--repo", repo.repo, "--state", "open", "--limit", "20", "--json", "number,title,body"]);
    return listed.ok ? listed.out.slice(0, 4000) : "";
  } catch {
    return "";
  }
}

async function deliverOnGitHub(input: {
  readonly team: string;
  readonly title: string;
  readonly humanGoal: string;
  readonly plan: string;
  readonly requirements?: string;
  readonly repo: TargetRepo;
  readonly repos: readonly TargetRepo[];
  readonly checkout: string;
  readonly teamDir?: string;
  readonly id: string;
  readonly branch: string;
  readonly provider?: ModelProvider;
  readonly dataDir?: string;
  readonly pathOwnership?: PathOwnershipConfig | null;
  readonly refactorOnly?: boolean;
}): Promise<EngineerResult> {
  const { repo, checkout, id } = input;
  let branch = input.branch;
  const checks: { name: string; ok: boolean; detail: string }[] = [];
  const prepared = prepareCheckout(repo, checkout, branch);
  branch = prepared.branch;
  checks.push({
    name: "github-branch",
    ok: prepared.ok,
    detail: prepared.ok ? `Checked out ${branch} of ${repo.repo}.` : prepared.out,
  });
  let generated:
    | {
        summary: string;
        files: readonly string[];
        testOutput: string;
      }
    | undefined;
  let generationUnavailable = false;
  if (prepared.ok) {
    const gitDirRaw = run("git", ["-C", checkout, "rev-parse", "--absolute-git-dir"]);
    if (gitDirRaw.ok) {
      const criteria = typedCriteriaFromGoal(input.humanGoal);
      const criteriaProblems = typedCriterionProblems({ criteria });
      if (criteriaProblems.length > 0) {
        return { mode: "github", issueUrl: "", pullUrl: "", commit: "", branch, checks: [{ name: "acceptance-schema", ok: false, detail: criteriaProblems.join("\n") }] };
      }
      const ids = criteria.map((item) => item.id);
      const scope = deliveryBrowserScope(input.pathOwnership ?? null);
      writeFileSync(join(gitDirRaw.out.trim(), "trio-acceptance.json"), JSON.stringify({ ids, criteria, scope, browserRequired: browserAppsInScope(checkout, scope).length > 0 }) + "\n");
    }
  }
  if (prepared.ok && input.provider !== undefined) {
    const built = await generateProduct({
      checkout,
      team: input.team,
      title: input.title,
      plan: input.plan,
      ...(input.requirements === undefined || input.requirements.trim() === ""
        ? {}
        : { requirements: input.requirements }),
      provider: input.provider,
      issues: openHandoffIssues(repo),
      ...(input.dataDir === undefined ? {} : { dataDir: input.dataDir }),
      ...(input.teamDir === undefined ? {} : { teamDir: input.teamDir }),
      ...(repo.stack === undefined ? {} : { stack: repo.stack }),
      contracts: contractContext(input.dataDir),
      ...(input.pathOwnership === undefined || input.pathOwnership === null ? {} : { pathOwnership: input.pathOwnership }),
      ...(input.refactorOnly === true ? { refactorOnly: true } : {}),
    });
    if (built.unavailable) {
      generationUnavailable = true;
    } else {
      checks.push({
        name: "generate",
        ok: built.ok,
        detail: built.detail,
      });
      checks.push({
        name: "generated-tests",
        ok: built.ok,
        detail: built.ok ? `Generated automated tests passed.\n${built.detail}` : built.detail.slice(0, 2500),
      });
      if (built.ok) generated = { summary: built.summary, files: built.files, testOutput: built.testOutput };
    }
  }
  if (prepared.ok && !trioOwnedCheckout(checkout)) checks.push(...productStandardChecks(checkout));

  const issueTitle = githubIssueTitle(input.humanGoal, input.plan);
  const issue = run("gh", [
    "issue",
    "create",
    "--repo",
    repo.repo,
    "--title",
    issueTitle,
    "--body",
    githubIssueBody({ team: input.team, humanGoal: input.humanGoal, plan: input.plan, repo: repo.repo }),
  ]);
  const createdIssue = issue.ok ? (issue.out.split("\n").at(-1) ?? "") : "";
  const issueUrl = /^https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/issues\/\d+$/.test(createdIssue) ? createdIssue : "";
  checks.push({ name: "github-issue", ok: issue.ok && issueUrl !== "", detail: issueUrl === "" ? issue.out || "Fix: GitHub issue was not created." : issueUrl });

  let recordedCommit = "";
  let pullUrl = "";
  const generationReady = input.provider === undefined || generated !== undefined || generationUnavailable;
  const blocked = checks.some((check) => !check.ok);
  if (prepared.ok && generationReady && !blocked && input.provider !== undefined && !generationUnavailable) {
    const empty = emptyDeliveryProblems(checkout);
    if (empty.length > 0) {
      checks.push({ name: "product-change", ok: false, detail: empty.join("\\n") });
      return { mode: "github", issueUrl, pullUrl: "", commit: "", branch, checks };
    }
    checks.push({ name: "product-change", ok: true, detail: "The delivery changes product code or tests." });
  }
  if (prepared.ok && generationReady && !blocked) {
    const deliveryDir = join(checkout, ".trio-delivery");
    mkdirSync(deliveryDir, { recursive: true });
    writeFileSync(
      join(deliveryDir, `${id}.json`),
      `${JSON.stringify({ team: input.team, title: input.title, branch, issueUrl, ...(input.refactorOnly === true ? { refactorOnly: true } : {}) }, null, 2)}\n`,
    );
    if (input.pathOwnership) {
      const problems = pathOwnershipProblems(checkout, undefined, input.team);
      if (problems.length > 0) {
        checks.push({ name: "path-ownership", ok: false, detail: problems.join("\n") });
        return { mode: "github", issueUrl, pullUrl: "", commit: "", branch, checks };
      }
    }
    const lockProblem = regenerateLockfile(checkout);
    if (lockProblem !== undefined) {
      checks.push({ name: "lockfile", ok: false, detail: lockProblem });
      return { mode: "github", issueUrl, pullUrl: "", commit: "", branch, checks };
    }
    const fastForward = preserveFastForwardHistory(checkout, branch);
    if (!fastForward.ok) {
      checks.push({ name: "github-push", ok: false, detail: fastForward.detail });
      return { mode: "github", issueUrl, pullUrl: "", commit: "", branch, checks };
    }
    stageDeliveryFiles(checkout);
    const integrity = [...productGateIntegrityProblems(checkout), ...committedBuildArtefactProblems(checkout)];
    if (integrity.length > 0) {
      checks.push({ name: "gate-integrity", ok: false, detail: integrity.join("\n") });
      return {
        mode: "github",
        issueUrl,
        pullUrl: "",
        commit: "",
        branch,
        checks,
      };
    }
    const committed = run("git", [
      "-C",
      checkout,
      "-c",
      "user.name=Trio Engineer",
      "-c",
      "user.email=trio@localhost",
      "commit",
      "-m",
      issueTitle.slice(0, 72),
    ]);
    const head = run("git", ["-C", checkout, "rev-parse", "HEAD"]);
    const headSha = head.ok ? (head.out.split("\n")[0] ?? "") : "";
    if (isGitSha(headSha) && (committed.ok || /nothing to commit/i.test(committed.out))) recordedCommit = headSha;
    if (recordedCommit !== "" && generated !== undefined) {
      recordContracts(input.dataDir, input.team, checkout, repo, input.repos);
    }
    checks.push({
      name: "github-commit",
      ok: (committed.ok || /nothing to commit/i.test(committed.out)) && recordedCommit !== "",
      detail: recordedCommit === "" ? committed.out || head.out || "Fix: git commit did not record a SHA." : recordedCommit,
    });
    const pushed = recordedCommit === "" ? { ok: false, out: "Fix: skip push because no git commit was recorded." } : run("git", ["-C", checkout, "push", "-u", "origin", branch], 120_000);
    checks.push({ name: "github-push", ok: pushed.ok, detail: pushed.ok ? branch : pushed.out });
    if (pushed.ok) {
      const pull = run("gh", [
        "pr",
        "create",
        "--repo",
        repo.repo,
        "--head",
        branch,
        "--base",
        repo.defaultBranch,
        "--title",
        issueTitle,
        "--body",
        buildPullRequestBody({
          team: input.team,
          humanGoal: input.humanGoal,
          plan: input.plan,
          issueUrl,
          checks,
          ...(generated === undefined ? {} : { engineerSummary: generated.summary, files: generated.files, testOutput: generated.testOutput }),
        }),
      ]);
      const created = pull.ok ? (pull.out.split("\n").at(-1) ?? "") : "";
      const open = /already exists:\s*(https:\/\/\S+)/.exec(pull.out)?.[1] ?? "";
      if (isPullRequestUrl(created)) pullUrl = created;
      else if (isPullRequestUrl(open)) pullUrl = open;
      const ok = pullUrl !== "";
      if (ok && input.teamDir !== undefined) recordOpenDelivery(input.teamDir, input.humanGoal, pullUrl);
      checks.push({ name: "github-pr", ok, detail: ok ? pullUrl : pull.out || "Fix: GitHub pull request was not created." });
      if (ok && branch !== input.branch) {
        const superseded = closeSupersededPullRequests(repo, input.branch, branch, pullUrl);
        checks.push({ name: "github-superseded-pr", ok: superseded.ok, detail: superseded.detail });
      }
    }
  }

  return {
    mode: "github",
    issueUrl,
    pullUrl,
    branch,
    commit: pullUrl === "" ? "" : recordedCommit,
    checks,
  };
}


function deliveryBrowserScope(ownership: PathOwnershipConfig | null): BrowserScope {
  if (ownership === null) return {};
  const owned = [
    ...ownership.ownedPaths,
    ...ownership.sharedPaths.filter((item) => item.owner === ownership.team).map((item) => item.path),
  ];
  if (owned.length === 0 && ownership.teamOwners.some((owner) => owner.team !== ownership.team)) {
    return { ownedPaths: [], includeOtherApps: ownership.defaultOwner === ownership.team };
  }
  return { ownedPaths: owned };
}

export function closeDeliveryWithRecordedReason(input: { teamDir: string; pullUrl: string; reason: string; goal?: string }): { ok: boolean; detail: string } {
  const reason = input.reason.trim();
  if (reason === "") return { ok: false, detail: "Fix: closing a delivery needs a recorded reason." };
  const match = /github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/.exec(input.pullUrl);
  if (match === null) return { ok: false, detail: "Fix: the pull request URL is not a GitHub pull request." };
  const records = readDeliveryGoals(input.teamDir);
  const found = records.find((item) => item.state === "open" && item.pullUrl === input.pullUrl);
  const goal = found?.goal ?? input.goal ?? input.pullUrl;
  const closedPull = run("gh", ["pr", "close", match[2] ?? "", "--repo", match[1] ?? "", "--comment", "Closed with recorded reason: " + reason]);
  if (!closedPull.ok) return { ok: false, detail: closedPull.out || "Fix: the pull request could not be closed." };
  const closed = closeDeliveryWithReason(input.teamDir, goal, reason, input.pullUrl);
  if (closed === undefined) return { ok: false, detail: "Fix: the closing reason could not be recorded." };
  return { ok: true, detail: "Closed " + input.pullUrl + " with recorded reason: " + reason };
}

export function legacyPullRequestState(pullUrl: string): "open" | "closed" | "merged" | "unknown" {
  const match = /github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/.exec(pullUrl);
  if (match === null) return "unknown";
  const viewed = run("gh", ["pr", "view", match[2] ?? "", "--repo", match[1] ?? "", "--json", "state"]);
  if (!viewed.ok) return "unknown";
  try {
    const parsed = JSON.parse(viewed.out) as { state?: unknown };
    const state = typeof parsed.state === "string" ? parsed.state.toLowerCase() : "";
    return state === "open" || state === "closed" || state === "merged" ? state : "unknown";
  } catch {
    return "unknown";
  }
}

export async function runEngineer(input: {
  readonly team: string;
  readonly title: string;
  readonly humanGoal?: string;
  readonly plan?: string;
  readonly requirements?: string;
  readonly repos: readonly TargetRepo[];
  readonly teamDir: string;
  readonly targetRoot?: string;
  readonly provider?: ModelProvider;
  readonly dataDir?: string;
  readonly configRoot?: string;
  readonly refactorOnly?: boolean;
}): Promise<EngineerResult> {
  const repo = input.repos[0];
  const humanGoal = input.humanGoal ?? input.title;
  const plan = input.plan ?? input.title;
  const overlap = overlappingDeliveryProblem(input.teamDir, humanGoal);
  if (overlap !== undefined) {
    return { mode: "github", issueUrl: "", pullUrl: "", commit: "", branch: "", checks: [{ name: "overlapping-delivery", ok: false, detail: overlap }] };
  }
  const id = localId(input.team, humanGoal);
  const branch = `trio/${input.team}/${id}`;
  const commit = createHash("sha256").update(`${branch}:${input.title}`).digest("hex");

  for (const target of input.repos) {
    const ownership = resolveDeliveryPathOwnership(input.team, target, input.configRoot);
    const overlaps = ownership === null ? [] : ownershipOverlapProblems(ownership);
    if (overlaps.length > 0) {
      return {
        mode: deliveryMode(input.repos),
        issueUrl: "",
        pullUrl: "",
        commit: "",
        branch,
        checks: [{ name: "path-ownership", ok: false, detail: overlaps.join("\n") }],
      };
    }
  }

  if (deliveryMode(input.repos) === "github" && repo !== undefined) {
    const results: EngineerResult[] = [];
    for (const target of input.repos) {
      const checkout = checkoutPath(input.teamDir, target);
      results.push(
        await deliverOnGitHub({
          team: input.team,
          title: input.title,
          humanGoal,
          plan,
          ...(input.requirements === undefined || input.requirements.trim() === ""
            ? {}
            : { requirements: input.requirements }),
          repo: target,
          repos: input.repos,
          checkout,
          teamDir: input.teamDir,
          id,
          branch,
          pathOwnership: resolveDeliveryPathOwnership(input.team, target, input.configRoot),
          ...(input.provider === undefined ? {} : { provider: input.provider }),
          ...(input.dataDir === undefined ? {} : { dataDir: input.dataDir }),
          ...(input.refactorOnly === true ? { refactorOnly: true } : {}),
        }),
      );
    }
    const first = results[0];
    if (first === undefined) {
      return {
        mode: "github",
        issueUrl: "",
        pullUrl: "",
        branch,
        commit: "",
        checks: [],
      };
    }
    return {
      ...first,
      checks: results.flatMap((result) => result.checks),
    };
  }

  const checks: { name: string; ok: boolean; detail: string }[] = [];
  const localRoots: { readonly checkout: string; readonly repo: TargetRepo | undefined }[] = [];
  if (input.configRoot !== undefined) {
    for (const target of input.repos) {
      if (target.path === undefined || target.path === "") continue;
      const checkout = productCheckoutPath(input.configRoot, {
        name: target.name,
        repo: target.repo,
        defaultBranch: target.defaultBranch,
        role: target.role ?? "fullstack",
        stack: target.stack ?? "node",
        path: target.path,
      });
      if (existsSync(checkout)) localRoots.push({ checkout, repo: target });
    }
  }
  if (localRoots.length === 0 && input.targetRoot !== undefined && existsSync(input.targetRoot)) {
    localRoots.push({ checkout: input.targetRoot, repo });
  }
  if (localRoots.length > 0) {
    for (const local of localRoots) {
      const listed = run("git", ["-C", local.checkout, "rev-parse", "--is-inside-work-tree"]);
      checks.push({
        name: "target-root",
        ok: listed.ok,
        detail: listed.ok ? "Target checkout is a git work tree." : listed.out || "Target checkout is missing git.",
      });
      const localOwnership = resolveDeliveryPathOwnership(input.team, local.repo, input.configRoot);
      if (input.provider !== undefined && listed.ok) {
        const built = await generateProduct({
          checkout: local.checkout,
          team: input.team,
          title: input.title,
          plan,
          ...(input.requirements === undefined || input.requirements.trim() === ""
            ? {}
            : { requirements: input.requirements }),
          provider: input.provider,
          ...(input.dataDir === undefined ? {} : { dataDir: input.dataDir }),
          ...(local.repo?.stack === undefined ? {} : { stack: local.repo.stack }),
          contracts: contractContext(input.dataDir),
          ...(localOwnership === null ? {} : { pathOwnership: localOwnership }),
        });
        if (!built.unavailable) {
          checks.push({ name: "generate", ok: built.ok, detail: built.detail });
          checks.push({
            name: "generated-tests",
            ok: built.ok,
            detail: built.ok ? `Generated automated tests passed.\n${built.detail}` : built.detail.slice(0, 2500),
          });
          if (built.ok) recordContracts(input.dataDir, input.team, local.checkout, local.repo, input.repos);
        }
      }
      if (!trioOwnedCheckout(local.checkout)) checks.push(...productStandardChecks(local.checkout));
      if (localOwnership !== null && listed.ok) {
        const problems = [...ownershipOverlapProblems(localOwnership), ...pathOwnershipProblems(local.checkout, undefined, input.team)];
        checks.push({ name: "path-ownership", ok: problems.length === 0, detail: problems.length === 0 ? "The delivery changes only paths owned by " + input.team + "." : [...new Set(problems)].join("\n") });
      }
    }
  } else {
    checks.push({ name: "target-root", ok: true, detail: "Local mode uses a recorded commit without a remote checkout." });
  }

  const repoName = repo?.repo ?? `local/${input.team}`;
  return {
    mode: "local",
    issueUrl: `local://${repoName}/issues/${id}`,
    pullUrl: `local://${repoName}/pull/${id}`,
    branch,
    commit,
    checks: [...checks, { name: "local-record", ok: true, detail: `Recorded ${commit.slice(0, 12)} on ${branch}.` }],
  };
}

export async function runQualityAssurance(input: {
  readonly commit: string;
  readonly checks: readonly { name: string; ok: boolean; detail: string }[];
  readonly urls: readonly string[];
  readonly mode?: DeliveryMode;
}): Promise<QaResult> {
  const evidence: { name: string; status: number; assertion: string; ok: boolean }[] = [];
  for (const check of input.checks) {
    evidence.push({
      name: check.name,
      status: check.ok ? 200 : 500,
      assertion: check.detail,
      ok: check.ok,
    });
  }
  for (const url of input.urls) {
    try {
      const response = await fetch(url, { redirect: "manual" });
      const ok = response.status >= 200 && response.status < 400;
      evidence.push({
        name: `http:${url}`,
        status: response.status,
        assertion: `GET ${url} returned ${response.status} for commit ${input.commit.slice(0, 12)}`,
        ok,
      });
      if (ok && process.env.TRIO_QA_BROWSER === "1") {
        const browser = await browserCheck(url, input.commit);
        evidence.push(browser);
      }
    } catch (error) {
      evidence.push({
        name: `http:${url}`,
        status: 0,
        assertion: error instanceof Error ? error.message : "request failed",
        ok: false,
      });
    }
  }
  if (evidence.length === 0) {
    evidence.push({
      name: "commit-lock",
      status: 200,
      assertion: `Exact commit ${input.commit} recorded for independent review.`,
      ok: input.commit.length === 64,
    });
  }
  const stub =
    input.mode === "local" ||
    input.urls.some((url) => url.startsWith("local://")) ||
    input.checks.some((check) => check.name === "local-record");
  if (stub) {
    evidence.push({
      name: "local-stub",
      status: 0,
      assertion: "Delivery ran in local stub mode without a real GitHub pull request or QA verification.",
      ok: false,
    });
    return { verdict: "stub", evidence };
  }
  return { verdict: evidence.every((item) => item.ok) ? "pass" : "fail", evidence };
}

async function browserCheck(
  url: string,
  commit: string,
): Promise<{ name: string; status: number; assertion: string; ok: boolean }> {
  try {
    const { chromium } = await import("playwright");
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      const response = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 15_000 });
      const status = response?.status() ?? 0;
      const title = await page.title();
      return {
        name: `browser:${url}`,
        status,
        assertion: `Browser opened ${url} with status ${status} and title ${title} for commit ${commit.slice(0, 12)}`,
        ok: status >= 200 && status < 400,
      };
    } finally {
      await browser.close();
    }
  } catch (error) {
    return {
      name: `browser:${url}`,
      status: 0,
      assertion: error instanceof Error ? error.message : "browser check failed",
      ok: false,
    };
  }
}

export async function createHandoffIssue(input: {
  readonly sourceTeam: string;
  readonly targetTeam: string;
  readonly summary: string;
  readonly contract: string;
  readonly repos: readonly TargetRepo[];
}): Promise<{ issueUrl: string; mode: DeliveryMode }> {
  const repo = input.repos[0];
  if (deliveryMode(input.repos) === "github" && repo !== undefined) {
    const created = run("gh", [
      "issue",
      "create",
      "--repo",
      repo.repo,
      "--title",
      `Handoff ${input.sourceTeam} -> ${input.targetTeam}`,
      "--body",
      `${input.summary}\n\nContract: ${input.contract}\n\nSource team: ${input.sourceTeam}\nTarget team: ${input.targetTeam}`,
    ]);
    if (created.ok) {
      const url = created.out.split("\n").at(-1) ?? `https://github.com/${repo.repo}/issues`;
      return { issueUrl: url, mode: "github" };
    }
  }
  const id = localId(input.sourceTeam, `${input.targetTeam}:${input.summary}`);
  return { issueUrl: `local://handoff/${input.sourceTeam}/${input.targetTeam}/${id}`, mode: "local" };
}
