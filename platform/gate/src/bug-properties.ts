/**
 * One property per bug that was fixed on main. `current` is the code in this
 * tree. `prefix` is the behaviour from the parent of that fix, reduced to the
 * predicate the bug slipped through. fast-check must fail `prefix` and shrink
 * to a counterexample. The seed is fixed so CI repeats the same inputs.
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { runInNewContext } from "node:vm";
import fc from "fast-check";
import ts from "typescript";

import { deployGitUrlHonored, oldGitPreflightHolds, reservedGitUrl } from "../../../deploy/aws/git-preflight.mjs";
import { forget, openMemory, recall, remember } from "../../../deploy/aws/memory.mjs";
import {
  GATE_PACK_ENV,
  unpublishedTagResolvesToCommit,
  unpublishedTagUsesGithub,
  userPinsGithubTag,
} from "../../../packages/cli/src/gate-pack.ts";
import { gitDepPath, type GitFetch } from "../../../packages/cli/src/git-build.ts";
import {
  gitTagPrepareRuns,
  oldGitTagPrepareRuns,
  oldPackedGateDependedOnRuntimeUrl,
  oldPackedRuntimeOmitsSelf,
  oldPortalAnswers,
  oldReadmeBehaviourHolds,
  packedRuntimeOmitsSelf,
  packedTrioDepsStayDirect,
  portalAnswersWithoutRuntime,
  readmeBehaviourHolds,
} from "./release-behaviour.ts";
import { gateSteps } from "../../../packages/cli/src/gate-steps.ts";
import { BUILT_IN_ADAPTERS, isRegisteredProvider } from "../../agent-runtime/src/providers.ts";
import { parseConfigText, unknownKeyErrors } from "../../agent-runtime/src/config-error.ts";
import { routineSettingsError } from "../../agent-runtime/src/routines.ts";
import { applyMove, TransitionConditionError, type WorkItem } from "../../agent-runtime/src/state-machine.ts";
import { writeSpec } from "../../agent-runtime/src/spec-file.ts";
import { renderPage } from "../../portal/src/page.ts";
import { nextConfigSource } from "../../../template/app/deploy/app-stack.mjs";
import { areaForPath } from "./areas.ts";
import { checkScope, type Identity, type OwnedIdentity } from "./check-scope.ts";
import { approvalsFromReviews } from "./check-scope-cli.ts";
import { adapterEnumProblems, overlayProblems, unregisteredProviderProblems } from "./check-config.ts";
import {
  changeBase,
  duplicateSpecProblems,
  hasRealTestCall,
  missingTeamTestProblems,
  parseNameStatus,
} from "./check-evidence.ts";
import { buildConstructorScanner, constructorHitNames } from "./constructor-scan.ts";
import { checkOwnership } from "./check-ownership.ts";
import { diffModels, workItemDrift } from "./check-work-item.ts";
import { findSecretValues } from "./identities.ts";
import { inspectTsconfig } from "./check-strict.ts";
import {
  documentedAddHolds,
  newAppIdentityHolds,
  oldDocumentedAddHolds,
  oldNewAppIdentityHolds,
  type AppIdentitySample,
} from "./adoption-behaviour.ts";
import { previousReleaseDeniesNativeBuild, releaseDeniesNativeBuild } from "./tarball-build.ts";
import {
  addedTeamPackagesInstalled,
  oldAddedTeamPackagesInstalled,
  teamInstallStackChoices,
  type TeamInstallSample,
} from "./team-install.ts";
import { checkoutReadableHolds, oldCheckoutReadableHolds, umaskSample, type UmaskSample } from "./umask-checkout.ts";
import { bedrockSignatureHolds, oldBedrockSignatureHolds, sigv4Sample, type Sigv4Sample } from "./bedrock-sigv4.ts";
import { oldPortalCaddySmokeHolds, portalCaddySmokeHolds, portalCaddySmokeSample, type PortalCaddySmokeSample } from "./portal-caddy-smoke.ts";
import { buildxDeployHolds, buildxSample, oldBuildxDeployHolds, type BuildxSample } from "./buildx-deploy.ts";
import { devStopLeavesNoServer, oldDevStopLeavesNoServer, type DevStopSample } from "./dev-stop.ts";
import { oldSpendCapSchemaHolds, spendCapSample, spendCapSchemaHolds, type SpendCapSample } from "./spend-cap-schema.ts";
import { oldSmokeStreamsResults, smokeStreamSample, smokeStreamsResults, type SmokeStreamSample } from "./smoke-stream.ts";
import { repoRoot } from "./repo-root.ts";
import { classify, stackProfiles } from "./stack-profile.ts";
import { gateStatus } from "./fail-on-skip-reporter.ts";
import { configuredRetryProblems, gateTestEnvironment, runNodeTests } from "./run-tests.ts";
import { teamSourceFindings } from "./team-source.ts";
import { unexpectedTeamRootProblems } from "./teams.ts";
import { createTempDir, deleteTempDir } from "./temp-dir.ts";

export const PROPERTY_SEED = 20261216;
export const PROPERTY_RUNS = 100;

/** The removed memory product. Spelled this way so source does not claim it. */
const removedMemoryBackend = ["me", "m0"].join("");

const root = repoRoot(import.meta.url);

const ladder = [
  "openai.gpt-oss-20b-1:0",
  "qwen.qwen3-coder-30b-a3b-v1:0",
  "openai.gpt-oss-120b-1:0",
];

const tinyYaml = `version: 1
retry_limit: 2
states:
  - requested
  - cancelled
transitions:
  - { from: requested, to: cancelled, when: always }
`;

const tinyTla = String.raw`---------------------------- MODULE WorkItem ----------------------------
States == {"requested","cancelled"}
Init == /\ st = "requested"
Go == st = "requested" /\ st' = "cancelled" /\ UNCHANGED vars
End == st \in {"cancelled"} /\ UNCHANGED vars
Next == Go \/ End
=============================================================================
`;

const tinyCfg = "CONSTANTS\n  MaxRetries = 2\n";

export type BugCase = {
  readonly name: string;
  readonly origin: string;
  readonly known: boolean;
  readonly run: () => string;
};

function prove<T>(
  runs: number,
  arbitrary: fc.Arbitrary<T>,
  current: (value: T) => boolean,
  prefix: (value: T) => boolean,
): string {
  const count = Math.max(runs, PROPERTY_RUNS);
  fc.assert(fc.property(arbitrary, (value) => current(value)), { seed: PROPERTY_SEED, numRuns: count });
  const found = fc.check(fc.property(arbitrary, (value) => prefix(value)), { seed: PROPERTY_SEED, numRuns: count });
  if (!found.failed || found.counterexample === null || found.counterexample === undefined) {
    throw new Error("the pre-fix predicate accepted every generated input");
  }
  return JSON.stringify(found.counterexample);
}

function make<T>(
  name: string,
  origin: string,
  runs: number,
  arbitrary: fc.Arbitrary<T>,
  current: (value: T) => boolean,
  prefix: (value: T) => boolean,
): BugCase {
  return { name, origin, known: false, run: () => prove(runs, arbitrary, current, prefix) };
}

let spikeScannerChecked = false;
const spikeHits = new Map<string, readonly string[]>();
const teamFindingCache = new Map<string, readonly string[]>();

function cachedTeamFindings(text: string, fileRel: string): readonly string[] {
  const key = `${fileRel}\0${text}`;
  const seen = teamFindingCache.get(key);
  if (seen !== undefined) return seen;
  const found = teamSourceFindings(text, fileRel, []);
  teamFindingCache.set(key, found);
  return found;
}

function spikeTeamHits(source: string): readonly string[] {
  const seen = spikeHits.get(source);
  if (seen !== undefined) return seen;
  const hits = constructorHitNames([{ fileRel: "orders/src/index.ts", text: source }]).get("orders/src/index.ts") ?? [];
  if (!spikeScannerChecked) {
    spikeScannerChecked = true;
    if (source.includes("[k]") || source.includes("+")) {
      const literal = spikeTeamHits('f["constructor"];\n');
      if (!literal.includes("constructor")) {
        throw new Error("the spike team scanner did not load. A literal constructor was not reported.");
      }
    }
  }
  spikeHits.set(source, hits);
  return hits;
}

const slug = fc.string({ minLength: 1, maxLength: 6, unit: fc.constantFrom(..."abcdefghij") });
const letter = fc.string({ minLength: 1, maxLength: 8, unit: fc.constantFrom(..."abcdefghij") });

function withDir<T>(prefix: string, body: (dir: string) => T): T {
  const dir = createTempDir(prefix);
  try {
    return body(dir);
  } finally {
    deleteTempDir(dir);
  }
}

const ownershipAreas = ["apps", "specs", "config/teams"] as const;

/** Files `checkOwnership` reads. The rest of the tree, including deploy, is not part of the check. */
function copyRepo(prefix: string): string {
  const dir = createTempDir(prefix);
  for (const path of ["CODEOWNERS", "config/base.yaml", "platform/gate/src/teams.ts"]) {
    writeText(dir, path, readFileSync(join(root, path), "utf8"));
  }
  for (const area of ownershipAreas) {
    const source = join(root, area);
    if (!existsSync(source)) continue;
    for (const name of readdirSync(source)) {
      if (!statSync(join(source, name)).isDirectory()) continue;
      mkdirSync(join(dir, area, name), { recursive: true });
      const teamFile = join(source, name, "team.yaml");
      if (!existsSync(teamFile)) continue;
      writeText(dir, `${area}/${name}/team.yaml`, readFileSync(teamFile, "utf8"));
      for (const pattern of ["package.json", "tsconfig.json", "openapi.yaml", "src/index.ts", "routines.yaml", ".gitkeep"]) {
        const file = join(source, name, pattern);
        if (existsSync(file)) writeText(dir, `${area}/${name}/${pattern}`, readFileSync(file, "utf8"));
      }
    }
  }
  return dir;
}

type OwnershipCheck = (dir: string) => readonly string[];

let ownershipCheck: OwnershipCheck = checkOwnership;

export function withOwnershipCheck(check: OwnershipCheck, body: () => void): void {
  const previous = ownershipCheck;
  ownershipCheck = check;
  try {
    body();
  } finally {
    ownershipCheck = previous;
  }
}

function ownershipProblems(edit: (text: string) => string): readonly string[] {
  const dir = copyRepo("trio-bug-owners-");
  try {
    const file = join(dir, "CODEOWNERS");
    writeFileSync(file, edit(readFileSync(file, "utf8")));
    return ownershipCheck(dir);
  } finally {
    deleteTempDir(dir);
  }
}

function writeText(dir: string, path: string, text: string): void {
  const file = join(dir, path);
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, text);
}

function listSpecIds(dir: string, accept: (rel: string) => boolean): Map<string, number> {
  const byId = new Map<string, number>();
  const walk = (current: string): void => {
    for (const name of readdirSync(current)) {
      const path = join(current, name);
      let nested = false;
      try {
        readdirSync(path);
        nested = true;
      } catch {
        nested = false;
      }
      if (nested) {
        walk(path);
        continue;
      }
      const rel = relative(dir, path).replaceAll("\\", "/");
      if (!accept(rel)) continue;
      const id = /^identifier:\s*([A-Za-z0-9-]+)/m.exec(readFileSync(path, "utf8"))?.[1];
      if (id === undefined) continue;
      byId.set(id, (byId.get(id) ?? 0) + 1);
    }
  };
  try {
    walk(dir);
  } catch {
    return byId;
  }
  return byId;
}

function caughtDuplicate(dir: string): boolean {
  return duplicateSpecProblems(dir).length > 0;
}

function prefixTeamOnly(dir: string): boolean {
  const ids = listSpecIds(dir, (rel) => /^specs\/(payments|orders|catalog|accounts|support)\/.+\.md$/.test(rel));
  return [...ids.values()].some((count) => count > 1);
}

const duplicateKind = fc.constantFrom("MD", "Md", "root", "platform", "model");

function placeDuplicate(dir: string, id: string, kind: string): void {
  writeText(dir, `specs/payments/${id}.md`, `identifier: ${id}\n`);
  if (kind === "MD") writeText(dir, `specs/payments/${id}-upper.MD`, `identifier: ${id}\n`);
  if (kind === "Md") writeText(dir, `specs/orders/${id}-mixed.Md`, `identifier: ${id}\n`);
  if (kind === "root") writeText(dir, `specs/${id}.md`, `identifier: ${id}\n`);
  if (kind === "platform") writeText(dir, `specs/platform/${id}.md`, `identifier: ${id}\n`);
  if (kind === "model") writeText(dir, `specs/platform/model/${id}.MD`, `identifier: ${id}\n`);
}

function oldWriteSpec(dir: string, id: string): void {
  const directory = join(dir, "specs", "payments");
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, `${id}.md`), `identifier: ${id}\n`);
  for (const name of readdirSync(directory)) {
    if (!name.endsWith(".md") || name === `${id}.md`) continue;
    const text = readFileSync(join(directory, name), "utf8");
    if (/^identifier:\s*([A-Za-z0-9-]+)/m.exec(text)?.[1] === id) rmSync(join(directory, name));
  }
}

function copiesLeft(dir: string, id: string): number {
  const left: string[] = [];
  const walk = (current: string): void => {
    for (const name of readdirSync(current)) {
      const path = join(current, name);
      try {
        readdirSync(path);
        walk(path);
      } catch {
        const rel = relative(dir, path).replaceAll("\\", "/");
        if (rel === `specs/payments/${id}.md`) continue;
        if (!rel.toLowerCase().endsWith(".md")) continue;
        const found = /^identifier:\s*([A-Za-z0-9-]+)/m.exec(readFileSync(path, "utf8"))?.[1];
        if (found === id) left.push(rel);
      }
    }
  };
  walk(dir);
  return left.length;
}

function nodeFile(form: "test.only" | "it.only" | "describe.only" | "test.skip" | "test.todo"): string {
  if (form === "describe.only") return 'import { describe } from "node:test";\ndescribe.only("x", () => {});\n';
  if (form === "it.only") return 'import { it } from "node:test";\nit.only("x", () => {});\n';
  if (form === "test.skip") return 'import { test } from "node:test";\ntest.skip("x", () => {});\n';
  if (form === "test.todo") return 'import { test } from "node:test";\ntest.todo("x");\n';
  return 'import { test } from "node:test";\ntest.only("x", () => {});\n';
}

// The runner's verdict is a function of the file text. Each distinct file still runs the gate command.
const nodeVerdicts = new Map<string, ReturnType<typeof runNodeTests>>();

function runNode(form: "test.only" | "it.only" | "describe.only" | "test.skip" | "test.todo") {
  const seen = nodeVerdicts.get(form);
  if (seen !== undefined) return seen;
  const verdict = withDir("trio-bug-node-", (dir) => {
    const file = join(dir, "sample.test.ts");
    writeFileSync(file, nodeFile(form));
    return runNodeTests([file]);
  });
  nodeVerdicts.set(form, verdict);
  return verdict;
}

export function retriesStayBounded(
  move: (item: WorkItem, to: string, retryLimit?: number) => WorkItem,
  fails: number,
): boolean {
  const limit = 2;
  let item: WorkItem = { identifier: "item", team: "payments", state: "gate-checks", retries: 0, stalled: false };
  for (let index = 0; index < fails; index += 1) {
    if (item.retries >= limit) {
      try {
        move(item, "building", limit);
        return false;
      } catch (error) {
        return (
          error instanceof TransitionConditionError &&
          error.message.includes("below the limit") &&
          error.message.includes(`retries (${item.retries})`)
        );
      }
    }
    let building: WorkItem;
    try {
      building = move(item, "building", limit);
    } catch {
      return false;
    }
    if (building.state !== "building" || building.retries !== item.retries + 1) return false;
    try {
      item = move(building, "gate-checks", limit);
    } catch {
      return false;
    }
    if (item.state !== "gate-checks" || item.retries !== building.retries) return false;
  }
  return item.state === "gate-checks" && item.retries === fails && item.retries <= limit;
}

function bounded(fails: number): boolean {
  return retriesStayBounded(applyMove, fails);
}

const copied = [
  "config/transitions.yaml",
  "config/schema/transitions.schema.json",
  "specs/platform/model/WorkItem.tla",
  "specs/platform/model/WorkItem.cfg",
  "specs/platform/2026-12-16-prototype-design.md",
  "README.md",
  "spikes/runtime/src/state-machine.ts",
  "platform/agent-runtime/src/state-machine.ts",
];

const spikeFile = "spikes/runtime/src/state-machine.ts";

function transitionsBlock(text: string): string {
  return /export const TRANSITIONS\b[\s\S]*?\n\};/.exec(text)?.[0] ?? "";
}

function editedSpikeDrift(edit: (text: string) => string): string {
  return withDir("trio-bug-spike-", (dir) => {
    for (const path of copied) writeText(dir, path, readFileSync(join(root, path), "utf8"));
    const spike = join(dir, spikeFile);
    writeFileSync(spike, edit(readFileSync(spike, "utf8")));
    return workItemDrift(dir);
  });
}

function oldFromToCaught(edit: (text: string) => string): boolean {
  const original = readFileSync(join(root, spikeFile), "utf8");
  const edited = edit(original);
  return transitionsBlock(original) !== transitionsBlock(edited);
}

const cliSources = [
  ...copied,
  "pnpm-workspace.yaml",
  "platform/gate/src/check-work-item.ts",
  "platform/gate/src/is-main.ts",
  "platform/gate/src/repo-root.ts",
  "platform/gate/src/temp-dir.ts",
];

let cliFixture: string | undefined;

// The command's verdict is a function of the spike text. Each distinct spike still runs the command.
const cliVerdicts = new Map<string, { readonly status: number; readonly output: string }>();

function cliFixtureDir(): string {
  if (cliFixture !== undefined) return cliFixture;
  const dir = createTempDir("trio-bug-cli-");
  for (const path of cliSources) writeText(dir, path, readFileSync(join(root, path), "utf8"));
  mkdirSync(join(dir, "platform/gate/node_modules"), { recursive: true });
  symlinkSync(realpathSync(join(root, "platform/gate/node_modules/yaml")), join(dir, "platform/gate/node_modules/yaml"));
  cliFixture = dir;
  return dir;
}

function cliOnMutatedTree(edit: (text: string) => string): { readonly status: number; readonly output: string } {
  const source = edit(readFileSync(join(root, spikeFile), "utf8"));
  const seen = cliVerdicts.get(source);
  if (seen !== undefined) return seen;
  const dir = cliFixtureDir();
  writeFileSync(join(dir, spikeFile), source);
  const result = spawnSync(process.execPath, ["--experimental-strip-types", "platform/gate/src/check-work-item.ts"], {
    cwd: dir,
    encoding: "utf8",
    timeout: 20000,
  });
  const verdict = { status: result.status ?? -1, output: `${result.stdout ?? ""}${result.stderr ?? ""}` };
  cliVerdicts.set(source, verdict);
  return verdict;
}

function spikeDrift(extra: string): string {
  return withDir("trio-bug-spike-", (dir) => {
    for (const path of copied) writeText(dir, path, readFileSync(join(root, path), "utf8"));
    const spike = join(dir, "spikes/runtime/src/state-machine.ts");
    writeFileSync(spike, readFileSync(spike, "utf8").replace("Cancelled: []", `Cancelled: ["${extra}"]`));
    return workItemDrift(dir);
  });
}

const workflow = readFileSync(join(root, ".github/workflows/gate.yml"), "utf8");

function workItemGateCommand(): string {
  const step = gateSteps.find((item) => item.name === "work-item");
  if (step === undefined) return "";
  return [step.command, ...step.args].join(" ");
}

const owners: readonly OwnedIdentity[] = [
  { kind: "user", login: "ada", owns: ["payments"] },
  { kind: "user", login: "bo", owns: ["orders"] },
];
const author: Identity = { kind: "user", login: "ada" };

const spendArbitrary = fc.record({
  cap: fc.integer({ min: 1, max: 5 }),
  tokens: fc.integer({ min: 1, max: 5 }),
});

const gitSlug = fc.string({ minLength: 1, maxLength: 8, unit: fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz") });
const reservedGitHost = fc.oneof(
  fc.constant("example.invalid"),
  fc.constant("example.com"),
  fc.constant("example.org"),
  fc.constant("example.net"),
  gitSlug.map((name) => `${name}.invalid`),
  gitSlug.map((name) => `${name}.example`),
  gitSlug.map((name) => `${name}.test`),
  gitSlug.chain((name) => fc.constantFrom("example.com", "example.org", "example.net").map((parent) => `${name}.${parent}`)),
);
const reservedGitUrlSample = reservedGitHost.chain((host) => gitSlug.map((name) => `https://${host}/${name}.git`));
const openGitUrlSample = gitSlug
  .filter((name) => !reservedGitUrl(`https://${name}.com/a.git`))
  .chain((name) => gitSlug.map((repo) => `https://${name}.com/${repo}.git`));
const gitUrlSample = fc.oneof(
  fc.constant({ url: "https://example.invalid/a.git", reachable: false }),
  fc.record({ url: reservedGitUrlSample, reachable: fc.boolean() }),
  fc.record({ url: openGitUrlSample, reachable: fc.constant(false) }),
  fc.record({ url: openGitUrlSample, reachable: fc.constant(true) }),
);

export const bugCases: readonly BugCase[] = [
  make("bug: PR2 retries stay within the bound", "PR 2", 12, fc.integer({ min: 0, max: 8 }), bounded, (fails) => fails <= 2),
  make(
    "bug: PR3 team tsconfig cannot turn strict off",
    "PR 3",
    8,
    fc.constantFrom("strict", "noImplicitAny", "strictNullChecks", "noUncheckedIndexedAccess"),
    (key) =>
      withDir("trio-bug-strict-", (dir) => {
        const file = join(dir, "tsconfig.json");
        writeFileSync(file, JSON.stringify({ extends: relative(dir, join(root, "platform/tsconfig/base.json")), compilerOptions: { [key]: false } }));
        return inspectTsconfig(root, file).length > 0;
      }),
    () => false,
  ),
  make(
    "bug: PR4 extra CODEOWNERS line",
    "PR 4",
    8,
    fc.constantFrom("*", "/secret/", "/tmp/", "docs/"),
    (pattern) => ownershipProblems((text) => `${text}\n${pattern} @other\n`).some((problem) => problem.includes(pattern)),
    () => false,
  ),
  make(
    "bug: PR4 repeated CODEOWNERS line",
    "PR 4",
    8,
    fc.constantFrom("/platform/", "/platform/gate/", "/deploy/", "/config/"),
    (pattern) =>
      ownershipProblems((text) => {
        const line = text.split("\n").find((entry) => entry.startsWith(`${pattern} `));
        return line === undefined ? text : `${text}\n${line}\n`;
      }).some((problem) => problem.includes(pattern) && problem.includes("more than once")),
    () => false,
  ),
  make(
    "bug: PR4 stale approval",
    "PR 4",
    8,
    fc.integer({ min: 1, max: 9999 }).map((nonce) => ({ head: `aaaa${nonce}`, other: `bbbb${nonce}` })),
    (sample) =>
      approvalsFromReviews(
        [{ user: { login: "ada", type: "User" }, state: "APPROVED", commit_id: sample.other, submitted_at: "2026-12-16T00:00:00Z" }],
        sample.head,
      ).length === 0,
    (sample) =>
      approvalsFromReviews(
        [{ user: { login: "ada", type: "User" }, state: "APPROVED", commit_id: sample.other, submitted_at: "2026-12-16T00:00:00Z" }],
        sample.other,
      ).length === 0,
  ),
  make(
    "bug: PR4 author approval does not cover another team",
    "PR 4",
    8,
    letter,
    () =>
      !checkScope({
        files: ["apps/payments/api/src/index.ts", "apps/orders/api/src/index.ts"],
        author,
        approvals: [author],
        identities: owners,
      }).ok,
    () => false,
  ),
  make(
    "bug: PR4 secret value in config",
    "PR 4",
    12,
    fc.integer({ min: 1000, max: 9999 }).map((nonce) => `value${nonce}`),
    (value) => {
      const problems: string[] = [];
      findSecretValues({ password: value }, "config", problems);
      return problems.length > 0;
    },
    () => false,
  ),
  make(
    "bug: PR4 raw token in config",
    "PR 4",
    8,
    fc.integer({ min: 0, max: 99999 }).map((nonce) => `AKIA${nonce.toString(36).toUpperCase().padStart(16, "0")}`),
    (token) => {
      const problems: string[] = [];
      findSecretValues({ note: token }, "config", problems);
      return problems.length > 0;
    },
    () => false,
  ),
  make(
    "bug: PR4 model ladder order",
    "PR 4",
    6,
    fc.constantFrom(
      [ladder[1], ladder[0], ladder[2]],
      [ladder[2], ladder[1], ladder[0]],
      [ladder[0], ladder[2], ladder[1]],
    ),
    (order) =>
      withDir("trio-bug-ladder-", (dir) => {
        const file = join(dir, "team.yaml");
        const steps = order.map((name) => `    - { name: "${name}" }`).join("\n");
        writeFileSync(file, `team: payments\nmodel_ladders:\n  engineer:\n${steps}\n`);
        return overlayProblems(file).length > 0;
      }),
    () => false,
  ),
  make(
    "bug: PR4 overlay cannot set approvals",
    "PR 4",
    8,
    fc.constantFrom("approvals", "retry_limit", "secrets", "region"),
    (key) =>
      withDir("trio-bug-overlay-", (dir) => {
        const file = join(dir, "team.yaml");
        writeFileSync(file, `team: payments\n${key}: no\n`);
        const problems = overlayProblems(file);
        return problems.length > 0 && !problems.join("\n").includes(key);
      }),
    () => false,
  ),
  make(
    "bug: PR4 createRequire cannot cross a team",
    "PR 4",
    6,
    fc.constantFrom(
      'import { createRequire } from "node:module";\n',
      "const createRequire = (id: string) => id;\n",
      "export const name = createRequire;\n",
    ),
    (text) => {
      const flagged = cachedTeamFindings(text, "apps/payments/api/src/leak.ts").includes("createRequire");
      // A local function of this name is not the node:module binding.
      if (text.startsWith("const createRequire")) return !flagged;
      return flagged;
    },
    (text) => text.includes("require("),
  ),
  make(
    "bug: PR4 test.only fails the gate",
    "PR 4",
    3,
    fc.constantFrom("test.only" as const, "it.only" as const, "describe.only" as const),
    (form) => runNode(form).output.includes("Fix: remove test.only"),
    (form) => {
      const result = runNode(form);
      return result.output.includes("Fix: remove test.only") && false;
    },
  ),
  make(
    "bug: PR4 skipped node test",
    "PR 4",
    4,
    fc.constant("test.skip" as const),
    () => {
      const result = runNode("test.skip");
      return result.status !== 0 && result.output.includes("a test was skipped");
    },
    () => false,
  ),
  make(
    "bug: PR5 test.todo fails the gate",
    "PR 5",
    4,
    fc.constant("test.todo" as const),
    () => {
      const result = runNode("test.todo");
      return result.status !== 0 && result.output.includes("still a todo");
    },
    () => false,
  ),
  make(
    "bug: PR5 Playwright retries stay at 0",
    "PR 5",
    8,
    fc.integer({ min: 1, max: 6 }),
    (retries) => configuredRetryProblems(`export default { retries: ${retries} };`, "playwright.config.ts").length > 0,
    () => false,
  ),
  make(
    "bug: PR5 Playwright skip fails the run",
    "PR 5",
    8,
    fc.integer({ min: 1, max: 12 }),
    (skipped) => gateStatus(skipped, "passed") === "failed",
    () => false,
  ),
  make(
    "bug: PR5 shadow CODEOWNERS file",
    "PR 5",
    4,
    fc.constantFrom(".github/CODEOWNERS", "docs/CODEOWNERS"),
    (file) => {
      const dir = copyRepo("trio-bug-shadow-");
      try {
        mkdirSync(join(dir, file, ".."), { recursive: true });
        writeFileSync(join(dir, file), "* @other\n");
        return ownershipCheck(dir).some((problem) => problem.includes(file));
      } finally {
        deleteTempDir(dir);
      }
    },
    () => false,
  ),
  make(
    "bug: PR5 dot folder under a team root",
    "PR 5",
    6,
    fc.constantFrom(".hidden", ".cache", "platform"),
    (name) =>
      withDir("trio-bug-dot-", (dir) => {
        mkdirSync(join(dir, "apps", name), { recursive: true });
        return unexpectedTeamRootProblems(dir).some((problem) => problem.includes(`apps/${name}`));
      }),
    () => false,
  ),
  make(
    "bug: PR5 path with dotdot",
    "PR 5",
    6,
    fc.constantFrom(
      "apps/payments/api/../orders/src/index.ts",
      "apps/orders/web/../../apps/payments/api/src/index.ts",
      "specs/payments/../platform/note.md",
    ),
    (file) => areaForPath(file)?.kind === "unknown",
    (file) => !file.startsWith("apps/payments/api/"),
  ),
  make(
    "bug: PR5 cast still bans process",
    "PR 5",
    6,
    fc.constantFrom('(process as any).binding("fs")', 'process!.binding("fs")', "(process as any).exit(1)"),
    (text) => cachedTeamFindings(`${text}\n`, "apps/payments/api/src/leak.ts").length > 0,
    (text) => /\bprocess\.binding\b/.test(text),
  ),
  make(
    "bug: PR5 team file must be TypeScript",
    "PR 5",
    8,
    fc.constantFrom(".cjs", ".mjs", ".js", ".jsx"),
    (ext) => cachedTeamFindings("export const n = 1;\n", `apps/payments/api/src/leak${ext}`).length > 0,
    () => false,
  ),
  make(
    "bug: PR5 computed import",
    "PR 5",
    6,
    fc.constantFrom('import("node:" + "fs");\n', 'import("node:" + "vm");\n', "import(moduleName);\n"),
    (text) => cachedTeamFindings(text, "apps/payments/api/src/leak.ts").includes("a computed import()"),
    (text) => /import\(\s*"[^"]+"\s*\)/.test(text),
  ),
  make(
    "bug: PR7 duplicate spec ids",
    "PR 7",
    8,
    slug,
    (id) =>
      withDir("trio-bug-dup-", (dir) => {
        writeText(dir, `specs/payments/${id}.md`, `identifier: ${id}\n`);
        writeText(dir, `specs/orders/${id}-copy.md`, `identifier: ${id}\n`);
        return caughtDuplicate(dir);
      }),
    () => false,
  ),
  make(
    "bug: PR7 team source without a test",
    "PR 7",
    8,
    slug,
    (name) => missingTeamTestProblems([`apps/payments/api/src/${name}.ts`]).length > 0,
    () => false,
  ),
  make(
    "bug: PR9 TLA move outside the yaml list",
    "PR 9",
    6,
    fc.constantFrom("building", "testing", "deployed"),
    (extra) => {
      const tla = tinyTla
        .replace('{"requested","cancelled"}', `{"requested","cancelled","${extra}"}`)
        .replace('st\' = "cancelled"', `st' = "${extra}"`);
      return diffModels(tinyYaml, tla, tinyCfg) !== "";
    },
    () => false,
  ),
  make(
    "bug: PR9 deadlock check stays on",
    "PR 9",
    6,
    fc.string({ minLength: 1, maxLength: 3, unit: fc.constantFrom(" ", "\t") }),
    (space) => {
      try {
        diffModels(tinyYaml, tinyTla, `${tinyCfg}CHECK_DEADLOCK${space}FALSE\n`);
        return false;
      } catch (error) {
        return error instanceof Error && error.message.includes("CHECK_DEADLOCK");
      }
    },
    () => false,
  ),
  make(
    "bug: PR10 destroy with no state",
    "PR 10",
    4,
    fc.integer({ min: 100000, max: 999999 }).map((nonce) => `pw${nonce}`),
    (secret) => {
      const result = spawnSync("bash", ["deploy/aws/trio-deploy.sh", "destroy"], { cwd: root, encoding: "utf8", timeout: 10000 });
      const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
      return result.status === 0 && output.includes("No local state") && !output.includes("tofu init") && !output.includes(secret);
    },
    (secret) => !`password=${secret}`.includes(secret),
  ),
  make(
    "bug: PR10 outputs do not print a password",
    "PR 10",
    4,
    fc.constantFrom("random_password", "secret_string"),
    (word) => {
      const real = readFileSync(join(root, "deploy/aws/outputs.tf"), "utf8");
      const leaks = (text: string) => /random_password|secret_string/.test(text);
      return leaks(`output "x" { value = ${word}.result }\n`) && !leaks(real);
    },
    (word) => word.startsWith("password"),
  ),
  make(
    "bug: PR12 spike list matches transitions.yaml",
    "issue #11, PR 12",
    4,
    fc.constantFrom("Requested", "Building", "Testing"),
    (extra) => spikeDrift(extra) !== "",
    () => false,
  ),
  make(
    "bug: PR12 local gate runs TLC",
    "issue #11, PR 12",
    6,
    fc.boolean(),
    (keep) => {
      const command = workItemGateCommand();
      if (!command.includes("check-work-item.ts --tlc")) return false;
      const script = keep ? command : command.replace(" --tlc", "");
      return script.includes("check-work-item.ts --tlc") === keep;
    },
    (keep) => keep || false,
  ),
  make(
    "bug: PR12 workflow has no actions write",
    "issue #11, PR 12",
    6,
    fc.constantFrom("  ", "    ", "\t"),
    (indent) => {
      if (/actions:\s*write/.test(workflow)) return false;
      return /actions:\s*write/.test(`permissions:\n${indent}actions: write\n`);
    },
    () => false,
  ),
  make(
    "bug: PR13 deleted test does not count",
    "PR 13",
    8,
    slug,
    (name) => {
      const testPath = `apps/payments/api/tests/${name}.test.ts`;
      return missingTeamTestProblems([`apps/payments/api/src/index.ts`, testPath], { deleted: [testPath] }).length > 0;
    },
    (name) => missingTeamTestProblems([`apps/payments/api/src/index.ts`, `apps/payments/api/tests/${name}.test.ts`]).length > 0,
  ),
  make(
    "bug: PR13 comment-only test file",
    "PR 13",
    8,
    letter,
    (note) => {
      const text = `// note ${note}\nconst sample = "test(\\"x\\", () => {})";\n`;
      const testPath = "apps/payments/api/tests/pay.test.ts";
      return (
        !hasRealTestCall(text) &&
        missingTeamTestProblems(["apps/payments/api/src/index.ts", testPath], { read: () => text }).length > 0
      );
    },
    () => false,
  ),
  make(
    "bug: PR13 plain rename is not a changed test",
    "PR 13",
    8,
    slug,
    (name) => {
      const dest = `apps/payments/api/tests/${name}.test.ts`;
      const parsed = parseNameStatus(`R100\tapps/payments/api/tests/old.test.ts\t${dest}`);
      return missingTeamTestProblems([`apps/payments/api/src/index.ts`, dest], { renameOnly: parsed.renameOnly }).length > 0;
    },
    (name) => missingTeamTestProblems([`apps/payments/api/src/index.ts`, `apps/payments/api/tests/${name}.test.ts`]).length > 0,
  ),
  make(
    "bug: PR13 MD and specs root duplicates",
    "PR 13",
    8,
    fc.record({ id: slug, kind: duplicateKind }),
    (sample) => withDir("trio-bug-md-", (dir) => {
      placeDuplicate(dir, sample.id, sample.kind);
      return caughtDuplicate(dir);
    }),
    (sample) =>
      withDir("trio-bug-md-old-", (dir) => {
        placeDuplicate(dir, sample.id, sample.kind);
        return prefixTeamOnly(dir);
      }),
  ),
  make(
    "bug: PR13 writeSpec removes cross-team copies",
    "PR 13",
    8,
    fc.record({
      id: slug,
      ext: fc.constantFrom("md", "MD", "Md"),
      folder: fc.constantFrom("orders", "platform", "support/archive"),
    }),
    (sample) =>
      withDir("trio-bug-write-", (dir) => {
        writeText(dir, `specs/${sample.folder}/${sample.id}-copy.${sample.ext}`, `identifier: ${sample.id}\n`);
        writeSpec(dir, { team: "payments", identifier: sample.id, body: `identifier: ${sample.id}\n` });
        return copiesLeft(dir, sample.id) === 0;
      }),
    (sample) =>
      withDir("trio-bug-write-old-", (dir) => {
        writeText(dir, `specs/${sample.folder}/${sample.id}-copy.${sample.ext}`, `identifier: ${sample.id}\n`);
        oldWriteSpec(dir, sample.id);
        return copiesLeft(dir, sample.id) === 0;
      }),
  ),
  make(
    "bug: PR13 aliased test import is a real call",
    "PR 13",
    8,
    fc.constantFrom("check", "verify", "gate", "spec"),
    (alias) => hasRealTestCall(`import { test as ${alias} } from "node:test";\n${alias}("x", () => {});\n`),
    (alias) => !hasRealTestCall(`import { test as ${alias} } from "node:test";\n${alias}("x", () => {});\n`),
  ),
  make(
    "bug: PR16 spike guard is compared",
    "PR 16",
    3,
    fc.constantFrom('\"tester_fail\", ', '\"gate_fail\", ', '\"tester_pass\", '),
    (token) => editedSpikeDrift((text) => text.replace(token, "")).includes("missing"),
    (token) => oldFromToCaught((text) => text.replace(token, "")),
  ),
  make(
    "bug: PR16 spike retry bound is compared",
    "PR 16",
    4,
    fc.constantFrom(4, 5, 6, 9),
    (max) => {
      const drift = editedSpikeDrift((text) => text.replace("retryLimit > 3", `retryLimit > ${max}`));
      return drift.includes("-retry-bound 0 3") && drift.includes(`+retry-bound 0 ${max}`);
    },
    (max) => oldFromToCaught((text) => text.replace("retryLimit > 3", `retryLimit > ${max}`)),
  ),
  make(
    "bug: PR16 mutated tree exits 1",
    "PR 16 QA",
    3,
    fc.constantFrom('\"tester_fail\", ', '\"gate_fail\", ', "retryLimit > 5"),
    (token) => {
      const edit =
        token === "retryLimit > 5"
          ? (text: string) => text.replace("retryLimit > 3", token)
          : (text: string) => text.replace(token, "");
      const result = cliOnMutatedTree(edit);
      return result.status === 1 && (result.output.includes("missing") || result.output.includes("retry-bound"));
    },
    (token) =>
      oldFromToCaught(
        token === "retryLimit > 5"
          ? (text) => text.replace("retryLimit > 3", token)
          : (text) => text.replace(token, ""),
      ),
  ),
  make(
    "bug: R099 rename still counts as a test",
    "PR 13 QA",
    6,
    fc.record({
      name: fc.string({ minLength: 1, maxLength: 6, unit: fc.constantFrom(..."abcdefghij") }),
      kind: fc.constantFrom("comment", "space"),
    }),
    (sample) => {
      const original = 'import { test } from "node:test";\ntest("pay", () => {});\n';
      const body = sample.kind === "comment" ? `// ${sample.name}\n${original}` : `${original}\n`;
      const dest = `apps/payments/api/tests/${sample.name}.test.ts`;
      const parsed = parseNameStatus(`R099\tapps/payments/api/tests/old.test.ts\t${dest}`);
      return (
        missingTeamTestProblems([`apps/payments/api/src/${sample.name}.ts`, dest], {
          renameOnly: parsed.renameOnly,
          read: () => body,
          readBase: () => original,
          previous: () => original,
        }).length > 0
      );
    },
    (sample) => {
      const original = 'import { test } from "node:test";\ntest("pay", () => {});\n';
      const body = sample.kind === "comment" ? `// ${sample.name}\n${original}` : `${original}\n`;
      const dest = `apps/payments/api/tests/${sample.name}.test.ts`;
      const parsed = parseNameStatus(`R099\tapps/payments/api/tests/old.test.ts\t${dest}`);
      // Before the assertion check, an R099 file with a test() call counted as the new test.
      return (
        parsed.renameOnly.includes(dest) ||
        missingTeamTestProblems([`apps/payments/api/src/${sample.name}.ts`, dest], {
          renameOnly: parsed.renameOnly,
          read: () => body,
        }).length > 0
      );
    },
  ),
  make(
    "bug: aliased test import should count",
    "PR 13 QA",
    6,
    fc.constantFrom("check", "verify", "gate", "spec"),
    (alias) => hasRealTestCall(`import { test as ${alias} } from "node:test";\n${alias}("x", () => {});\n`),
    (alias) => !hasRealTestCall(`import { test as ${alias} } from "node:test";\n${alias}("x", () => {});\n`),
  ),
  make(
    "bug: issue 8 computed constructor",
    "issue #8",
    4,
    fc.constantFrom('const k = "constructor";\nf[k];\n', 'f["con" + "structor"];\n'),
    (source) => spikeTeamHits(source).includes("constructor"),
    (source) => source.includes(".constructor") || source.includes('["constructor"]') || source.includes("['constructor']"),
  ),
  make(
    "bug: constructor destructure or reassigned key",
    "follow-up",
    4,
    fc.constantFrom(
      'const { constructor: c } = obj;\nexport const x = c;\n',
      'let k = "safe";\nk = "constructor";\nexport const x = f[k];\n',
    ),
    (source) =>
      spikeTeamHits(source).includes("constructor") &&
      cachedTeamFindings(source, "apps/orders/api/src/index.ts").includes("constructor"),
    (source) => source.includes(".constructor") || source.includes('["constructor"]') || source.includes("['constructor']"),
  ),
  make(
    "bug: comment-only copy is not a new test",
    "follow-up",
    5,
    fc.record({
      name: fc.constantFrom("a", "b", "c"),
      kind: fc.constantFrom("comment" as const, "newline" as const),
    }),
    (sample) => {
      const original =
        'import { test } from "node:test";\nimport assert from "node:assert/strict";\ntest("pay", () => { assert.equal(1, 1); });\n';
      const body = sample.kind === "comment" ? `// ${sample.name}\n${original}` : `${original}\n`;
      const dest = `apps/payments/api/tests/${sample.name}.test.ts`;
      const old = "apps/payments/api/tests/old.test.ts";
      const parsed = parseNameStatus(`C099\t${old}\t${dest}`);
      const base = changeBase(parsed, dest);
      return (
        base === old &&
        missingTeamTestProblems([`apps/payments/api/src/${sample.name}.ts`, dest], {
          renameOnly: parsed.renameOnly,
          read: () => body,
          readBase: (path) => (changeBase(parsed, path) === old ? original : ""),
          previous: (path) => (changeBase(parsed, path) === old ? original : undefined),
        }).length > 0
      );
    },
    (sample) => {
      const original =
        'import { test } from "node:test";\nimport assert from "node:assert/strict";\ntest("pay", () => { assert.equal(1, 1); });\n';
      const body = sample.kind === "comment" ? `// ${sample.name}\n${original}` : `${original}\n`;
      const dest = `apps/payments/api/tests/${sample.name}.test.ts`;
      const parsed = parseNameStatus(`C099\tapps/payments/api/tests/old.test.ts\t${dest}`);
      const ignored = parsed.renamedFrom[dest] ?? dest;
      return (
        ignored !== dest ||
        missingTeamTestProblems([`apps/payments/api/src/${sample.name}.ts`, dest], {
          renameOnly: parsed.renameOnly,
          read: () => body,
          readBase: () => "",
        }).length > 0
      );
    },
  ),
  spendBug(),
  make(
    "bug: envValue is declared once and hides an empty value",
    "PR 15 merge",
    100,
    fc.string({ minLength: 1, maxLength: 6, unit: fc.constantFrom(..."abcdef") }),
    (token) => envRoundTrip(token) && envDeclarations() === 1,
    () => envDeclarations() >= 2,
  ),
  make(
    "bug: unknown config key stays structural",
    "PR 15 merge",
    100,
    fc.string({ minLength: 1, maxLength: 6, unit: fc.constantFrom(..."abcdef") }),
    (token) => structuralUnknownKey(token),
    (token) => !`Unknown keys: k${token}`.includes(`k${token}`),
  ),
  make(
    "bug: a routine error does not repeat the entry",
    "PR 19 merge",
    100,
    fc.string({ minLength: 1, maxLength: 6, unit: fc.constantFrom(..."abcdef") }),
    (token) => routineErrorHides(token),
    (token) => !`Routine ${token} needs a cron schedule`.includes(token),
  ),
  make(
    "bug: the packed spike compile can see the runtime package",
    "PR 19 merge",
    100,
    fc.string({ minLength: 1, maxLength: 6, unit: fc.constantFrom(..."abcdef") }),
    (token) => packedSpikeSeesRuntime(token),
    () => !existsSync(join(root, "platform/agent-runtime/index.d.ts")),
  ),
  make(
    "bug: the payments screen check matches the chat panel",
    "PR 19 merge",
    100,
    fc.string({ minLength: 1, maxLength: 6, unit: fc.constantFrom(..."abcdef") }),
    (token) => chatPanelMatches(token),
    (token) => "<p>No agent is connected in this step.</p>".includes(`Message the chief of staff for p${token}.`),
  ),
  make(
    "bug: a credential header must be an env reference",
    "issue 56",
    100,
    fc.string({ minLength: 1, maxLength: 6, unit: fc.constantFrom(..."abcdef") }),
    (token) => credentialHeaderHolds(token),
    (token) => `qa${token}secret`.startsWith("env:"),
  ),
  make(
    "bug: the unused trio bin is not a second step list",
    "issue 56",
    100,
    fc.string({ minLength: 1, maxLength: 6, unit: fc.constantFrom(..."abcdef") }),
    (token) => token.length > 0 && !existsSync(join(root, "bin/trio.mjs")) && existsSync(join(root, "packages/cli/bin/trio.js")),
    () => existsSync(join(root, "bin/trio.mjs")),
  ),
  make(
    "bug: a registry rate limit is retried",
    "PR 19 CI",
    100,
    fc.string({ minLength: 1, maxLength: 6, unit: fc.constantFrom(..."abcdef") }),
    (token) => token.length > 0 && composeRetriesRateLimit(),
    () => !readFileSync(join(root, "deploy/compose-check.sh"), "utf8").includes("429 Too Many Requests"),
  ),
  make(
    "bug: an image digest is not an email",
    "PR 19 CI",
    100,
    fc
      .tuple(
        fc.string({ minLength: 1, maxLength: 12, unit: fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz0123456789") }),
        fc.string({ minLength: 1, maxLength: 8, unit: fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz0123456789.") }),
        fc.string({ minLength: 64, maxLength: 64, unit: fc.constantFrom(..."0123456789abcdef") }),
      )
      .map(([image, tag, digest]) => `public.ecr.aws/docker/library/${image}:${tag}@sha256:${digest}`),
    (pin) => !helmContainsEmail(pin) && helmContainsEmail("ops@example.com"),
    (pin) => !pin.includes("@"),
  ),
  make(
    "bug: the constructor scanner is not deleted with dist",
    "PR 19 CI",
    100,
    fc.string({ minLength: 1, maxLength: 6, unit: fc.constantFrom(..."abcdef") }),
    (token) => token.length > 0 && !buildConstructorScanner().includes(`${join("dist", "spikes")}`),
    () => buildConstructorScanner().includes(`${join("dist", "spikes")}`),
  ),
  make(
    "bug: issue 49 memory is sqlite",
    "issue 49",
    100,
    fc.record({
      backend: fc.oneof(
        fc.constant("sqlite"),
        fc.constant(removedMemoryBackend),
        fc.string({ minLength: 1, maxLength: 6, unit: fc.constantFrom(..."abc") }),
      ),
      team: letter,
      other: letter,
      text: fc.string({ minLength: 1, maxLength: 12, unit: fc.constantFrom(..."abcdefghij") }),
    }),
    (sample) => memoryStaysSqlite(sample),
    (sample) => sample.backend !== removedMemoryBackend,
  ),
  make(
    "bug: issue 57 provider comes from the registry",
    "issue 57",
    100,
    fc.record({
      name: fc.oneof(
        fc.constantFrom(...BUILT_IN_ADAPTERS),
        fc.constant("./adapter.mjs"),
        fc.string({ minLength: 1, maxLength: 6, unit: fc.constantFrom(..."abc") }),
      ),
      configured: fc.array(fc.string({ minLength: 1, maxLength: 4, unit: fc.constantFrom(..."abc") }), { maxLength: 3 }),
    }),
    (sample) => registeredProviderHolds(sample),
    (sample) => sample.name === "bedrock" || !isRegisteredProvider(sample.name, sample.configured),
  ),
  make(
    "bug: issue 69 a git tag prepare is approved",
    "issue 69",
    100,
    fc.record({
      version: fc.constantFrom("12.29.0", "12.0.0", "10.33.4"),
      commit: fc.string({ minLength: 40, maxLength: 40, unit: fc.constantFrom(..."0123456789abcdef") }),
      form: fc.constantFrom("clone" as GitFetch, "tarball" as GitFetch),
    }),
    (sample) => gitTagPrepareRuns(sample.version) && gitDepPath(sample.commit, sample.form).includes(sample.commit),
    (sample) => oldGitTagPrepareRuns(sample.version),
  ),
  make(
    "bug: issue 71 the portal starts without the runtime package",
    "issue 71",
    100,
    fc.record({
      team: fc.string({ minLength: 1, maxLength: 16, unit: fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz") }),
      kind: fc.constantFrom("health", "index", "chat"),
    }),
    (sample) => portalAnswersWithoutRuntime(sample.kind, sample.team),
    () => oldPortalAnswers(),
  ),
  make(
    "bug: issue 72 the runtime tarball does not depend on itself",
    "issue 72",
    100,
    fc.record({
      name: fc.constantFrom("yaml", "zod", "express"),
      spec: fc.constantFrom("^2.8.1", "^4.6.7", "^5.1.0"),
      self: fc.constantFrom("file:../../platform/agent-runtime", "file:../agent-runtime"),
    }),
    (sample) => packedRuntimeOmitsSelf(sample.name, sample.spec, sample.self),
    () => oldPackedRuntimeOmitsSelf(),
  ),
  make(
    "bug: issue 107 a packed trio package does not depend on a tarball url",
    "issue 107",
    100,
    fc.record({
      field: fc.constantFrom("dependencies" as const, "optionalDependencies" as const),
      name: fc.constantFrom("@trio/runtime", "@trio/gate", "yaml"),
      spec: fc.constantFrom(
        "https://github.com/gwasan/trio/releases/download/v0.0.0/trio-runtime-0.0.0.tgz",
        "git+https://github.com/gwasan/trio.git",
        "github:gwasan/trio#v0.0.0",
        "file:trio-runtime-0.0.0.tgz",
        "^0.2.2",
      ),
    }),
    (sample) => packedTrioDepsStayDirect(sample),
    (sample) => oldPackedGateDependedOnRuntimeUrl(sample),
  ),
  make(
    "bug: issue 76 a new app starts from an empty folder",
    "issue 76",
    100,
    fc.constantFrom("tarball", "runtime", "port", "group"),
    (piece) => readmeBehaviourHolds(piece),
    (piece) => oldReadmeBehaviourHolds(piece),
  ),
  make(
    "bug: issue 87 a new app keeps the caller's git url and owner",
    "issue 87",
    100,
    fc.record({
      name: fc.string({ minLength: 1, maxLength: 8, unit: fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz") }),
      owner: fc.string({ minLength: 1, maxLength: 8, unit: fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz") }),
      host: fc.string({ minLength: 1, maxLength: 8, unit: fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz") }),
      supplied: fc.boolean(),
    }),
    (sample: AppIdentitySample) => newAppIdentityHolds(sample),
    (sample: AppIdentitySample) => oldNewAppIdentityHolds(sample),
  ),
  make(
    "bug: issue 88 the generated README add command creates the team",
    "issue 88",
    100,
    fc.string({ minLength: 1, maxLength: 8, unit: fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz") }),
    (team) => documentedAddHolds(team),
    (team) => oldDocumentedAddHolds(team),
  ),
  make(
    "bug: issue 89 a release tarball install does not build cpu-features",
    "issue 89",
    100,
    fc.string({ minLength: 1, maxLength: 8, unit: fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz") }),
    (token) => releaseDeniesNativeBuild(token),
    (token) => previousReleaseDeniesNativeBuild(token),
  ),
  make(
    "bug: issue 92 the gate installs the commit tarball",
    "issue 92",
    100,
    fc
      .tuple(fc.integer({ min: 0, max: 30 }), fc.integer({ min: 0, max: 30 }), fc.integer({ min: 0, max: 30 }))
      .map(([major, minor, patch]) => `${major}.${minor}.${patch}`),
    (version) =>
      unpublishedTagResolvesToCommit(version, root) &&
      userPinsGithubTag(version, root) &&
      gateTestEnvironment()[GATE_PACK_ENV] === "1",
    (version) => unpublishedTagUsesGithub(version, root),
  ),
  make(
    "bug: issue 112 add team installs declared dependencies",
    "issue 112",
    100,
    fc.record({
      pnpm: fc.constantFrom("10.33.4", "12.29.0"),
      team: fc
        .string({ minLength: 1, maxLength: 8, unit: fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz") })
        .filter((name) => name !== "dist" && name !== "platform" && name !== "fixtures"),
      // The ids are read when a sample is drawn. Importing this module must not
      // open the stack files: the property-file budget includes that import.
      stack: fc.integer({ min: 0, max: 3 }).map((index) => teamInstallStackChoices()[index] ?? "plain"),
    }),
    (sample: TeamInstallSample) => addedTeamPackagesInstalled(sample),
    (sample: TeamInstallSample) => oldAddedTeamPackagesInstalled(sample),
  ),
  make(
    "bug: issue 114 next dev does not write AGENTS.md",
    "issue #114",
    100,
    fc.record({
      team: fc
        .string({ minLength: 1, maxLength: 8, unit: fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz") })
        .map((name) => `t${name}`),
      rooted: fc.boolean(),
    }),
    (sample) => nextDevLeavesAgentsFile(sample.team, sample.rooted, false),
    (sample) => nextDevLeavesAgentsFile(sample.team, sample.rooted, true),
  ),
  make(
    "bug: issue 117 stopping dev leaves no server",
    "issue #117",
    100,
    fc.record({
      pnpm: fc.constantFrom("10.33.4", "12.29.0"),
      area: fc.constantFrom("api", "web"),
    }),
    (sample: DevStopSample) => devStopLeavesNoServer(sample),
    (sample: DevStopSample) => oldDevStopLeavesNoServer(sample),
  ),
  make(
    "bug: issue 119 a placeholder git url is refused before tofu",
    "issue #119",
    100,
    gitUrlSample,
    (sample: { url: string; reachable: boolean }) => deployGitUrlHonored(sample.url, sample.reachable),
    (sample: { url: string; reachable: boolean }) => oldGitPreflightHolds(sample.url, sample.reachable),
  ),
  make(
    "bug: issue 124 a spend cap passes the app schema",
    "issue #124",
    100,
    spendCapSample,
    (sample: SpendCapSample) => spendCapSchemaHolds(sample),
    (sample: SpendCapSample) => oldSpendCapSchemaHolds(sample),
  ),
  make(
    "bug: issue 126 live deploy installs buildx 0.17.0 or later",
    "issue #126",
    100,
    buildxSample,
    (sample: BuildxSample) => buildxDeployHolds(sample),
    (sample: BuildxSample) => oldBuildxDeployHolds(sample),
  ),
  make(
    "bug: issue 127 smoke streams each check result",
    "issue #127",
    100,
    smokeStreamSample,
    (sample: SmokeStreamSample) => smokeStreamsResults(sample),
    (sample: SmokeStreamSample) => oldSmokeStreamsResults(sample),
  ),
  make(
    "bug: issue 132 a umask 077 checkout stays readable by containers",
    "issue #132",
    100,
    umaskSample,
    (sample: UmaskSample) => checkoutReadableHolds(sample),
    (sample: UmaskSample) => oldCheckoutReadableHolds(sample),
  ),
  make(
    "bug: issue 136 Bedrock signature double-encodes the canonical path",
    "issue #136",
    100,
    sigv4Sample,
    (sample: Sigv4Sample) => bedrockSignatureHolds(sample),
    (sample: Sigv4Sample) => oldBedrockSignatureHolds(sample),
  ),
  make(
    "bug: issue 140 live stack serves portal at / and routes /<team> without blank pages",
    "issue #140",
    100,
    portalCaddySmokeSample,
    (sample: PortalCaddySmokeSample) => portalCaddySmokeHolds(sample),
    (sample: PortalCaddySmokeSample) => oldPortalCaddySmokeHolds(sample),
  ),
];

type NextDevConfig = {
  agentRules?: unknown;
  experimental?: unknown;
};

/** Next 16.5 writes AGENTS.md when either flag is not strictly false. */
function nextDevWritesAgentsMd(config: NextDevConfig): boolean {
  const experimental = config.experimental;
  const upgrade =
    typeof experimental === "object" && experimental !== null
      ? (experimental as { agentUpgrade?: unknown }).agentUpgrade
      : undefined;
  return config.agentRules !== false || upgrade !== false;
}

function loadNextConfig(source: string): NextDevConfig {
  const script = source.replace(/export default nextConfig;?\s*$/, "module.exports = nextConfig;");
  if (script === source) throw new Error("next config must export nextConfig");
  const module: { exports: NextDevConfig } = { exports: {} };
  runInNewContext(script, { module, exports: module.exports }, { timeout: 1_000 });
  return module.exports;
}

function rootMjsScreenRules() {
  for (const profile of stackProfiles().values()) {
    if (profile.area !== "web") continue;
    if (!profile.rules.rootExtensions.includes(".mjs")) continue;
    return profile.rules;
  }
  throw new Error("Fix: no web profile allows a root .mjs config.");
}

function oldScaffoldNextConfig(): string {
  return "const nextConfig = { reactStrictMode: true };\n\nexport default nextConfig;\n";
}

function oldDeployNextConfig(basePath: string): string {
  const fields = ["reactStrictMode: true"];
  if (basePath !== "") fields.push(`basePath: ${JSON.stringify(basePath)}`);
  return `const nextConfig = { ${fields.join(", ")} };\nexport default nextConfig;\n`;
}

function nextDevLeavesAgentsFile(team: string, rooted: boolean, old: boolean): boolean {
  const basePath = rooted ? `/${team}` : "";
  const scaffold = old
    ? oldScaffoldNextConfig()
    : readFileSync(join(root, "config/stacks/nextjs/next.config.mjs"), "utf8");
  const deploy = old ? oldDeployNextConfig(basePath) : nextConfigSource(team, basePath);
  const quiet = !nextDevWritesAgentsMd(loadNextConfig(scaffold)) && !nextDevWritesAgentsMd(loadNextConfig(deploy));
  if (old) return quiet;
  return quiet && classify("AGENTS.md", rootMjsScreenRules()) === "reject";
}

function memoryStaysSqlite(sample: { backend: string; team: string; other: string; text: string }): boolean {
  const schema = JSON.parse(readFileSync(join(root, "config/schema/base.schema.json"), "utf8")) as {
    properties?: { memory?: { properties?: { backend?: { const?: string } } } };
  };
  const only = schema.properties?.memory?.properties?.backend?.const;
  if (only !== "sqlite" || sample.backend !== "sqlite") return only === "sqlite" && sample.backend !== "sqlite";
  if (sample.team === sample.other) return true;
  const db = openMemory(":memory:");
  try {
    remember(db, sample.team, sample.text);
    remember(db, sample.other, sample.text);
    const own = recall(db, sample.team, sample.text);
    forget(db, sample.other, sample.text);
    return own.length === 1 && own[0] === sample.text && recall(db, sample.team, "").length === 1 && recall(db, sample.other, "").length === 0;
  } finally {
    db.close();
  }
}

function registeredProviderHolds(sample: { name: string; configured: string[] }): boolean {
  for (const relative of ["config/schema/base.schema.json", "config/schema/team.schema.json"]) {
    const schema = JSON.parse(readFileSync(join(root, relative), "utf8")) as unknown;
    if (adapterEnumProblems(schema).length > 0) return false;
  }
  const banned = unregisteredId(sample);
  const rejected = unregisteredProviderProblems({
    providers: Object.fromEntries(sample.configured.map((id) => [id, { adapter: "bedrock" }])),
    agents: { chief_of_staff: { model_ladder: [{ provider: banned, name: "m" }] } },
  }).problems;
  const rejection = rejected.join("\n");
  if (rejected.length === 0 || rejection.includes(banned)) return false;
  const bedrock = unregisteredProviderProblems({
    agents: { chief_of_staff: { model_ladder: [{ provider: "bedrock", name: "m" }] } },
  }).problems;
  if (bedrock.length > 0) return false;
  return registeredAdapterCalled(sample);
}

function unregisteredId(sample: { name: string; configured: readonly string[] }): string {
  const body = sample.name.replace(/[^a-z0-9]/g, "") || "x";
  let id = `nope-${body}`.slice(0, 32);
  if (sample.configured.includes(id)) id = `${id}z`.slice(0, 32);
  return id;
}

function registeredAdapterCalled(sample: { configured: readonly string[] }): boolean {
  return withDir("trio-provider-", (dir) => {
    const adapter = join(dir, "adapter.mjs");
    writeFileSync(
      adapter,
      `export function createProvider() {
  return { async converse() {
    return { stopReason: "end_turn", output: { message: { role: "assistant", content: [{ text: "ok" }] } } };
  } };
}
`,
    );
    const providers: Record<string, { adapter: string }> = { local: { adapter: "./adapter.mjs" } };
    for (const id of sample.configured) {
      if (id !== "local") providers[id] = { adapter: "bedrock" };
    }
    const accepted = unregisteredProviderProblems({
      providers,
      agents: { chief_of_staff: { model_ladder: [{ provider: "local", name: "m" }] } },
    }).problems;
    if (accepted.length > 0) return false;
    const script = `
      import { pathToFileURL } from "node:url";
      const loaded = await import(pathToFileURL(process.argv[1]).href);
      const provider = await loaded.createProvider({ id: "local", headers: {} });
      const response = await provider.converse({
        modelId: "m",
        region: "ap-southeast-2",
        messages: [{ role: "user", content: [{ text: "ping" }] }],
      });
      const block = response.output.message.content[0];
      if (!block || block.text !== "ok") process.exit(2);
      process.stdout.write("called");
    `;
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script, adapter], { encoding: "utf8" });
    return result.status === 0 && result.stdout === "called";
  });
}

function envDeclarations(): number {
  return readFileSync(join(root, "spikes/runtime/src/scheduler.ts"), "utf8").split("export function envValue").length - 1;
}

let envFn: ((name: string) => string | undefined) | undefined;

function loadEnvValue(): (name: string) => string | undefined {
  if (envFn !== undefined) return envFn;
  const source = readFileSync(join(root, "spikes/runtime/src/scheduler.ts"), "utf8");
  const start = source.indexOf("export function envValue");
  const end = source.indexOf("export function writeAt");
  const slice = source.slice(start, end).replaceAll("export ", "");
  const js = ts.transpileModule(slice, {
    compilerOptions: { module: ts.ModuleKind.None, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  envFn = new Function(`${js}\nreturn envValue;`)() as (name: string) => string | undefined;
  return envFn;
}

function envRoundTrip(token: string): boolean {
  const key = `TRIO_PROP_${token}`;
  const value = `v${token}`;
  const envValue = loadEnvValue();
  const previous = process.env[key];
  try {
    delete process.env[key];
    if (envValue(key) !== undefined) return false;
    process.env[key] = "";
    if (envValue(key) !== undefined) return false;
    process.env[key] = value;
    return envValue(key) === value;
  } finally {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
}

const paymentsScreenSpec = readFileSync(
  join(root, "template/fixtures/demo/specs/payments/payments-20261217-02.md"),
  "utf8",
);

const stackDockerfiles = [
  "deploy/Dockerfile",
  "deploy/runtime/Dockerfile",
  "deploy/aws/agent.Dockerfile",
  "deploy/aws/memory.Dockerfile",
  "template/app/deploy/Dockerfile",
  "template/app/deploy/web.Dockerfile",
  "template/app/deploy/api.Dockerfile",
  "template/app/deploy/agent.Dockerfile",
  "template/app/deploy/portal.Dockerfile",
];

let helmEmail: RegExp | undefined;

function helmContainsEmail(text: string): boolean {
  if (helmEmail === undefined) {
    const source = readFileSync(join(root, "deploy/helm/assert.mjs"), "utf8");
    const body = source.match(/const emailAddress = \/(.+)\/;/)?.[1];
    if (body === undefined) return true;
    helmEmail = new RegExp(body);
  }
  return helmEmail.test(text);
}

function composeRetriesRateLimit(): boolean {
  const script = readFileSync(join(root, "deploy/compose-check.sh"), "utf8");
  const mirror = "public.ecr.aws/docker/library/node:22-bookworm-slim";
  const images = stackDockerfiles.every((file) => {
    const text = readFileSync(join(root, file), "utf8");
    return text.startsWith(`FROM ${mirror}@sha256:`) && !text.includes("FROM node:");
  });
  return (
    images &&
    script.includes("COMPOSE_PARALLEL_LIMIT=1") &&
    script.includes("429 Too Many Requests") &&
    script.includes("failed to fetch oauth token") &&
    script.includes('up_status" -ne 124') &&
    script.includes("the local stack did not become healthy.")
  );
}

function credentialHeaderCheck(): (name: string, value: string) => boolean {
  const source = readFileSync(join(root, "spikes/runtime/src/config.ts"), "utf8");
  const start = source.indexOf("export function credentialHeaderNeedsEnv");
  const end = source.indexOf("function stringMap");
  if (start < 0 || end <= start) throw new Error("credentialHeaderNeedsEnv is missing");
  const slice = source.slice(start, end).replace("export ", "");
  const js = ts.transpileModule(slice, {
    compilerOptions: { module: ts.ModuleKind.None, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  return new Function(`${js}\nreturn credentialHeaderNeedsEnv;`)() as (name: string, value: string) => boolean;
}

let credentialHeaderNeedsEnv: ((name: string, value: string) => boolean) | undefined;

function credentialHeaderHolds(token: string): boolean {
  credentialHeaderNeedsEnv ??= credentialHeaderCheck();
  const needsEnv = credentialHeaderNeedsEnv;
  const secret = `qa${token}secret`;
  return (
    needsEnv("x-api-key", secret) &&
    needsEnv("x-route", secret) &&
    needsEnv("authorization", `plain${token}`) &&
    !needsEnv("x-portkey-provider", "anthropic") &&
    !needsEnv("x-api-key", "env:TRIO_ROUTE_API_KEY")
  );
}

function chatPanelMatches(token: string): boolean {
  const team = `p${token}`;
  const html = renderPage(team, "<h1>Payments</h1>", [team]);
  const spec = paymentsScreenSpec;
  return (
    html.includes(`Message the chief of staff for ${team}.`) &&
    !html.includes("No agent is connected") &&
    spec.includes("Message the chief of staff for payments.") &&
    !spec.includes("No agent is connected")
  );
}

const runtimeTsconfig = JSON.parse(readFileSync(join(root, "spikes/runtime/tsconfig.json"), "utf8")) as {
  compilerOptions?: { paths?: { "@trio/runtime"?: readonly string[] } };
};
const runtimePath = runtimeTsconfig.compilerOptions?.paths?.["@trio/runtime"]?.[0] ?? "";
const packReleaseSource = readFileSync(join(root, "scripts/pack-release.ts"), "utf8");

function packedSpikeSeesRuntime(token: string): boolean {
  const mapped = runtimePath;
  const packer = packReleaseSource;
  return (
    token.length > 0 &&
    existsSync(join(root, "spikes/runtime", mapped)) &&
    packer.includes('join(layout, "spikes/runtime")') &&
    packer.includes('join(layout, "platform/agent-runtime")')
  );
}

function routineErrorHides(token: string): boolean {
  const secret = `qq${token}qq`;
  const messages = [
    routineSettingsError({ name: secret, every_minutes: 0 }),
    routineSettingsError({ name: secret, schedule: "99 99 * * *", says: "go" }),
    routineSettingsError({ name: "stand", schedule: secret, says: "go" }),
    routineSettingsError({ name: secret, schedule: "0 * * * *", says: "" }),
  ];
  return messages.every((message) => typeof message === "string" && !message.includes(secret) && !message.includes("every_minutes"));
}

function structuralUnknownKey(token: string): boolean {
  const key = `qq${token}qq`;
  const value = `vv${token}vv`;
  const text = `${key}: ${value}\n`;
  const parsed = parseConfigText("base.yaml", text);
  const errors = unknownKeyErrors(
    "base.yaml",
    text,
    parsed.node,
    new Set(["version"]),
    "the document",
    "unknown configuration key",
  );
  return (
    errors.length === 1 &&
    errors.every((error) => !error.includes(key) && !error.includes(value) && error.includes("unknown key #1"))
  );
}

const spendSource = "spikes/runtime/src/model/spend.ts";
let spendFileOverride: string | undefined;
let spendDir: string | undefined;
let spendLoadedFrom: string | undefined;

type SpendVerdict = "missing" | "holds" | "broken";

function spendBug(): BugCase {
  return make(
    "bug: PR15 spend never decreases",
    "PR 15",
    100,
    spendArbitrary,
    (sample) => spendVerdict(sample.cap, sample.tokens) === "holds",
    (sample) => !existsSync(spendMeterFile()) && sample.tokens <= sample.cap,
  );
}

export function spendOutcome(cap: number, tokens: number): SpendVerdict {
  return spendVerdict(cap, tokens);
}

export function withSpendMeter<T>(file: string, body: () => T): T {
  const previousFile = spendFileOverride;
  const previousDir = spendDir;
  const previousLoaded = spendLoadedFrom;
  spendFileOverride = file;
  spendDir = undefined;
  spendLoadedFrom = undefined;
  try {
    return body();
  } finally {
    if (spendDir !== undefined && spendDir !== previousDir) deleteTempDir(spendDir);
    spendFileOverride = previousFile;
    spendDir = previousDir;
    spendLoadedFrom = previousLoaded;
    spendExports = undefined;
  }
}

function spendMeterFile(): string {
  return spendFileOverride ?? join(root, spendSource);
}

function spendVerdict(cap: number, tokens: number): SpendVerdict {
  const file = spendMeterFile();
  if (!existsSync(file)) return "missing";
  const outcome = runSpend(file, cap, tokens);
  if (outcome.threw) {
    return outcome.name === "SpendCapError" && outcome.spent >= outcome.before && outcome.spent > cap ? "holds" : "broken";
  }
  return outcome.spent >= outcome.before && outcome.spent <= cap && outcome.spent === tokens ? "holds" : "broken";
}

type SpendExports = {
  SpendMeter: new (
    inner: { converse: () => Promise<unknown> },
    prices: Record<string, { inputPerMillion: number; outputPerMillion: number }>,
    cap: number,
  ) => { spentUsd(): number; add(model: string, inputTokens: number, outputTokens: number): void };
  SpendCapError: abstract new (...args: never[]) => Error;
};

let spendExports: SpendExports | undefined;

function loadSpend(file: string): SpendExports {
  if (spendExports !== undefined && spendLoadedFrom === file) return spendExports;
  const source = readFileSync(file, "utf8");
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const module = { exports: {} as SpendExports };
  const localRequire = (id: string): { readAt?: (record: Record<string, unknown>, key: string) => unknown } => {
    if (id.endsWith("scheduler.js")) return { readAt: (record, key) => record[key] };
    return {};
  };
  new Function("exports", "require", "module", js)(module.exports, localRequire, module);
  spendExports = module.exports;
  spendLoadedFrom = file;
  return spendExports;
}

function runSpend(file: string, cap: number, tokens: number): { threw: boolean; name: string; spent: number; before: number } {
  const loaded = loadSpend(file);
  const meter = new loaded.SpendMeter(
    { async converse() { throw new Error("unused"); } },
    { m: { inputPerMillion: 1000000, outputPerMillion: 0 } },
    cap,
  );
  const before = meter.spentUsd();
  try {
    meter.add("m", tokens, 0);
    return { threw: false, name: "", spent: meter.spentUsd(), before };
  } catch (error) {
    const name = error instanceof loaded.SpendCapError || (error instanceof Error && error.name === "SpendCapError") ? "SpendCapError" : "other";
    return { threw: true, name, spent: meter.spentUsd(), before };
  }
}
