import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync, globSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { stringify } from "yaml";

import {
  ConfigBoundaryError,
  mapChild,
  parseConfigText,
  renderConfigFailure,
  unknownKeyErrors,
} from "../../../platform/agent-runtime/src/config-error.ts";

import { overlayProblems, secretProblems, targetRepoProblems, unregisteredProviderProblems, validateSchema } from "../../../platform/gate/src/check-config.ts";
import { specFrontMatterProblems } from "../../../platform/gate/src/check-spec.ts";
import { commentProblems } from "../../../platform/gate/src/check-comments.ts";
import { loadProductPolicy, policyWeakeningProblems } from "../../../platform/workspace/src/policy.ts";
import { dynamicBypassProblems } from "../../../platform/gate/src/check-dynamic.ts";
import { platformDriftProblems } from "../../../platform/gate/src/platform-drift.ts";
import { scriptDriftProblems } from "../../../platform/gate/src/script-drift.ts";
import { duplicateSpecProblems, evidenceProblems } from "../../../platform/gate/src/check-evidence.ts";
import { checkOwnership } from "../../../platform/gate/src/check-ownership.ts";
import { externalRepoOnlyWorkspace } from "../../../platform/gate/src/external-workspace.ts";
import { checkStrict } from "../../../platform/gate/src/check-strict.ts";
import { isDirectRun } from "../../../platform/gate/src/is-main.ts";
import { runScopeCheck } from "../../../platform/gate/src/check-scope-cli.ts";
import { repoRoot } from "../../../platform/gate/src/repo-root.ts";
import { teamStackProblems } from "../../../platform/gate/src/stack-profile.ts";
import { approvedTeams } from "../../../platform/gate/src/teams.ts";
import { portalLinkProblems } from "../../../platform/portal/src/links.ts";
import { runPackageTasks } from "./turbo-run.ts";

import { gateSteps } from "./gate-steps.ts";
import { pinningProblems } from "../../../platform/gate/src/check-pinning.ts";
import { sharedMonorepoProblems } from "../../../platform/gate/src/shared-monorepo.ts";

import { parseSemver } from "./semver.ts";
import { trioExecArgs, trioRootFrom, trioVersion } from "./version.ts";

const require = createRequire(import.meta.url);

type AppSchemaNode = {
  properties?: Record<string, AppSchemaNode>;
};

let appSchemaCache: AppSchemaNode | undefined;

function appSchema(): AppSchemaNode {
  if (appSchemaCache !== undefined) return appSchemaCache;
  const file = join(trioRootFrom(import.meta.url), "config/schema/app.schema.json");
  appSchemaCache = JSON.parse(readFileSync(file, "utf8")) as AppSchemaNode;
  return appSchemaCache;
}

function namesFrom(node: AppSchemaNode | undefined): Set<string> {
  return new Set(Object.keys(node?.properties ?? {}));
}

/** Top-level keys `trio.config.yaml` may set. The app schema is the list. */
export function appDocumentKeys(): ReadonlySet<string> {
  return namesFrom(appSchema());
}

/** Keys allowed under one object in `trio.config.yaml`. The app schema is the list. */
export function appNestedKeys(section: string): ReadonlySet<string> {
  return namesFrom(appSchema().properties?.[section]);
}

const awsRegion = /^[a-z]{2}(-[a-z0-9]+)+$/;
const secretText = /AKIA[0-9A-Z]{16}|ASIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{20,}|github_pat_|sk-[A-Za-z0-9]{10,}|BEGIN [A-Z ]*PRIVATE KEY/;

type YamlRecord = Record<string, unknown>;

const appRule = "an app cannot change approvals, the state machine, checks, or the model ladder";

function loadYaml(file: string): { value: YamlRecord; text: string; node: NonNullable<ReturnType<typeof parseConfigText>["node"]> } {
  const text = readFileSync(file, "utf8");
  const parsed = parseConfigText(file, text);
  if (parsed.errors.length > 0 || parsed.node === null || typeof parsed.value !== "object" || parsed.value === null || Array.isArray(parsed.value)) {
    throw new ConfigBoundaryError(parsed.errors.join("\n"));
  }
  return { value: parsed.value as YamlRecord, text, node: parsed.node };
}

function readYaml(file: string): YamlRecord {
  return loadYaml(file).value;
}

function appKeyProblems(file: string, text: string, node: ReturnType<typeof parseConfigText>["node"]): string[] {
  const problems = unknownKeyErrors(file, text, node, appDocumentKeys(), "the document", appRule);
  problems.push(
    ...unknownKeyErrors(file, text, mapChild(node, "secrets"), appNestedKeys("secrets"), "secrets", appRule),
    ...unknownKeyErrors(file, text, mapChild(node, "run"), appNestedKeys("run"), "run", appRule),
    ...unknownKeyErrors(file, text, mapChild(node, "policy"), appNestedKeys("policy"), "policy", appRule),
    ...unknownKeyErrors(file, text, mapChild(node, "quality_tools"), appNestedKeys("quality_tools"), "quality_tools", appRule),
    ...unknownKeyErrors(file, text, mapChild(node, "bots"), appNestedKeys("bots"), "bots", appRule),
  );
  return problems;
}

export function trioConfigProblems(file: string): string[] {
  try {
    const loaded = loadYaml(file);
    return appKeyProblems(file, loaded.text, loaded.node);
  } catch (error) {
    return [renderConfigFailure(error)];
  }
}

function packageBin(name: string, binName: string): string {
  const paths = require.resolve.paths(name) ?? [];
  for (const entry of paths) {
    const pkgPath = join(entry, name, "package.json");
    if (!existsSync(pkgPath)) continue;
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { bin?: string | Record<string, string> };
    const relative = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.[binName];
    if (relative === undefined) continue;
    return join(dirname(pkgPath), relative);
  }
  throw new Error(`Fix: ${name} does not expose ${binName}.`);
}

function run(command: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv = process.env): number {
  const result = spawnSync(command, args, { cwd, stdio: "inherit", env });
  return result.status ?? 1;
}

function schemaBinary(appRoot: string, trioRoot: string): string {
  const fromEnv = process.env.TRIO_JSONSCHEMA_BIN;
  if (fromEnv !== undefined && fromEnv !== "" && existsSync(fromEnv)) return fromEnv;
  for (const root of [trioRoot, appRoot]) {
    const bin = join(root, ".venv/bin/check-jsonschema");
    if (existsSync(bin)) return bin;
  }
  const venv = join(appRoot, ".venv");
  const requirements = join(trioRoot, "platform/gate/requirements.txt");
  const created = spawnSync("python3", ["-m", "venv", venv], { cwd: appRoot, stdio: "inherit" });
  if (created.status !== 0) {
    throw new Error("Fix: install Python 3 so the gate can create .venv and install check-jsonschema.");
  }
  const pip = spawnSync(join(venv, "bin/pip"), ["install", "-r", requirements], { cwd: appRoot, stdio: "inherit" });
  if (pip.status !== 0) {
    throw new Error("Fix: pip install of check-jsonschema failed. The requirements file ships with trio.");
  }
  return join(venv, "bin/check-jsonschema");
}

export function appOverlayProblems(trioRoot: string, appRoot: string): readonly string[] {
  return mergedConfig(trioRoot, appRoot).problems;
}

function deployProblems(overlay: YamlRecord): string[] {
  const problems: string[] = [];
  if (secretText.test(stringify(overlay))) {
    problems.push("Fix: trio.config.yaml looks like it contains a key or token. Remove it.");
  }
  if ("region" in overlay && (typeof overlay.region !== "string" || !awsRegion.test(overlay.region))) {
    problems.push("Fix: region must look like ap-southeast-2. The default is Sydney.");
  }
  if ("teams" in overlay) {
    const teams = overlay.teams;
    const names = Array.isArray(teams) ? teams : [];
    if (!Array.isArray(teams) || names.some((name) => typeof name !== "string" || !/^[a-z][a-z0-9-]{0,31}$/.test(name))) {
      problems.push("Fix: teams must be a list of lowercase names.");
    }
  }
  if ("git" in overlay) {
    const git = overlay.git;
    const url =
      typeof git === "object" && git !== null && !Array.isArray(git) && "url" in git
        ? (git as { url?: unknown }).url
        : undefined;
    if (typeof url !== "string" || !url.startsWith("https://") || url.includes("@")) {
      problems.push("Fix: git.url must be an https URL without credentials.");
    }
  }
  if ("models" in overlay) {
    const models = overlay.models;
    if (!Array.isArray(models) || models.some((id) => typeof id !== "string" || !/^[a-z0-9][a-z0-9._:-]{0,127}$/.test(id))) {
      problems.push("Fix: models must be a list of Bedrock model ids.");
    }
  }
  if ("role_models" in overlay) {
    const roleModels = overlay.role_models;
    const allowed = new Set(["chat", "engineer", "chief_of_staff", "tester"]);
    if (typeof roleModels !== "object" || roleModels === null || Array.isArray(roleModels)) {
      problems.push("Fix: role_models in trio.config.yaml must be a mapping.");
    } else {
      for (const [role, id] of Object.entries(roleModels)) {
        if (!allowed.has(role) || typeof id !== "string" || !/^[a-z0-9][a-z0-9._:-]{0,127}$/.test(id)) {
          problems.push("Fix: role_models entries must be Bedrock model ids for chat, engineer, chief_of_staff, or tester.");
          break;
        }
      }
    }
  }
  if ("run" in overlay) {
    const run = overlay.run;
    if (typeof run !== "object" || run === null || Array.isArray(run)) {
      problems.push("Fix: run in trio.config.yaml must be a mapping.");
    }
  }
  if ("aws" in overlay) {
    const aws = overlay.aws;
    if (typeof aws !== "object" || aws === null || Array.isArray(aws)) {
      problems.push("Fix: aws in trio.config.yaml must be a mapping.");
    }
  }
  return problems;
}

function mergedConfig(trioRoot: string, appRoot: string): { readonly problems: string[]; readonly document?: YamlRecord } {
  const overlayFile = join(appRoot, "trio.config.yaml");
  let defaults: YamlRecord;
  let overlay: YamlRecord;
  try {
    defaults = readYaml(join(trioRoot, "config/base.yaml"));
    overlay = readYaml(overlayFile);
  } catch (error) {
    return { problems: [renderConfigFailure(error)] };
  }
  const problems = trioConfigProblems(overlayFile);
  problems.push(...policyWeakeningProblems(loadProductPolicy(""), loadProductPolicy(readFileSync(overlayFile, "utf8"))));
  if (overlay.extends !== "trio/defaults") {
    problems.push("Fix: trio.config.yaml extends must be trio/defaults.");
  }
  if (typeof overlay.trio !== "string" || parseSemver(overlay.trio) === undefined) {
    problems.push("Fix: trio.config.yaml trio must be a semver pin X.Y.Z.");
  }
  problems.push(...deployProblems(overlay));
  if ("secrets" in overlay) {
    const secrets = overlay.secrets;
    if (typeof secrets !== "object" || secrets === null || Array.isArray(secrets)) {
      problems.push("Fix: secrets in trio.config.yaml must be a mapping.");
    }
  }
  if (problems.length > 0) return { problems };
  const merged: YamlRecord = { ...defaults };
  if ("identities" in overlay) merged.identities = overlay.identities;
  const baseSecrets = defaults.secrets;
  const basePasswords =
    typeof baseSecrets === "object" && baseSecrets !== null && !Array.isArray(baseSecrets) &&
    "team_passwords" in baseSecrets && typeof baseSecrets.team_passwords === "object" && baseSecrets.team_passwords !== null
      ? { ...(baseSecrets.team_passwords as Record<string, string>) }
      : {};
  const extraSecrets = overlay.secrets;
  const extraPasswords =
    typeof extraSecrets === "object" && extraSecrets !== null && !Array.isArray(extraSecrets) &&
    "team_passwords" in extraSecrets && typeof extraSecrets.team_passwords === "object" && extraSecrets.team_passwords !== null
      ? (extraSecrets.team_passwords as Record<string, string>)
      : {};
  merged.secrets = { team_passwords: { ...basePasswords, ...extraPasswords } };
  merged.ui = mergedUi(defaults.ui, overlay);
  try {
    const bin = schemaBinary(appRoot, trioRoot);
    const checked = validateSchema(bin, join(trioRoot, "config/schema/app.schema.json"), overlayFile);
    if (!checked.ok && checked.message !== "") problems.push(checked.message);
  } catch (error) {
    problems.push(error instanceof Error ? error.message : "Fix: the app schema could not be checked.");
  }
  return { problems, document: merged };
}

function isMapping(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function repositoryFromGitUrl(url: unknown): string | undefined {
  if (typeof url !== "string" || !url.startsWith("https://") || url.includes("@")) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  const parts = parsed.pathname.replace(/\.git$/, "").split("/").filter((part) => part !== "");
  if (parts.length < 2) return undefined;
  const name = `${parts[0]}/${parts[1]}`;
  return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(name) ? name : undefined;
}

function mergedUi(defaults: unknown, overlay: YamlRecord): Record<string, unknown> {
  const ui = isMapping(defaults) ? { ...defaults } : {};
  const extra = isMapping(overlay.ui) ? overlay.ui : {};
  if (typeof extra.graphical_answers === "boolean") ui.graphical_answers = extra.graphical_answers;
  if (typeof extra.github_token === "string" && /^env:[A-Z][A-Z0-9_]{0,63}$/.test(extra.github_token)) {
    ui.github_token = extra.github_token;
  }
  if (typeof extra.github_repository === "string" && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(extra.github_repository)) {
    ui.github_repository = extra.github_repository;
  } else {
    const git = isMapping(overlay.git) ? repositoryFromGitUrl(overlay.git.url) : undefined;
    if (git !== undefined) ui.github_repository = git;
  }
  return ui;
}

export function configGate(trioRoot: string, appRoot: string): number {
  const problems: string[] = [];
  if (existsSync(join(appRoot, "config/base.yaml"))) {
    problems.push("Fix: remove config/base.yaml. trio.config.yaml extends trio defaults and cannot replace them.");
  }
  if (existsSync(join(appRoot, "config/transitions.yaml"))) {
    problems.push("Fix: remove config/transitions.yaml. The state machine stays in trio.");
  }
  const merged = mergedConfig(trioRoot, appRoot);
  problems.push(...merged.problems);
  if (merged.document === undefined) {
    for (const problem of problems) console.error(problem);
    return 1;
  }
  const teams = approvedTeams(appRoot);
  const passwords = (merged.document.secrets as { team_passwords: Record<string, string> }).team_passwords;
  const overlayPasswords = appPasswords(appRoot);
  for (const team of teams) {
    const expected = `secret://team-${team}-password`;
    if (passwords[team] !== expected) {
      problems.push(`Fix: set secrets.team_passwords.${team} to ${expected} in trio.config.yaml. Do not commit the password.`);
    }
  }
  for (const name of Object.keys(overlayPasswords)) {
    if (!teams.includes(name)) {
      problems.push(`Fix: secrets.team_passwords.${name} has no team. Remove it or run trio add team ${name}.`);
    }
  }
  const dir = mkdtempSync(join(tmpdir(), "trio-config-"));
  try {
    const mergedFile = join(dir, "base.yaml");
    writeFileSync(mergedFile, stringify(merged.document));
    const bin = schemaBinary(appRoot, trioRoot);
    const base = validateSchema(bin, join(trioRoot, "config/schema/base.schema.json"), mergedFile);
    if (!base.ok) problems.push(base.message);
    problems.push(...secretProblems(mergedFile));
    const providers = unregisteredProviderProblems(merged.document);
    problems.push(...providers.problems);
    for (const team of teams) {
      const teamFile = join(appRoot, "config/teams", team, "team.yaml");
      const routinesFile = join(appRoot, "config/teams", team, "routines.yaml");
      const teamResult = validateSchema(bin, join(trioRoot, "config/schema/team.schema.json"), teamFile);
      if (!teamResult.ok) problems.push(teamResult.message);
      const routinesResult = validateSchema(bin, join(trioRoot, "config/schema/routines.schema.json"), routinesFile);
      if (!routinesResult.ok) problems.push(routinesResult.message);
      problems.push(...secretProblems(teamFile), ...overlayProblems(teamFile), ...targetRepoProblems(teamFile, team), ...secretProblems(routinesFile));
      try {
        problems.push(...unregisteredProviderProblems(readYaml(teamFile), providers.names).problems);
      } catch (error) {
        problems.push(renderConfigFailure(error));
      }
    }
    problems.push(...teamStackProblems(appRoot));
    problems.push(...pinningProblems(appRoot));
    problems.push(...sharedMonorepoProblems(appRoot));
    for (const relative of ["deploy/helm/values.yaml", "deploy/compose.yaml", "trio.config.yaml", "config/portal.yaml"]) {
      const file = join(appRoot, relative);
      if (existsSync(file)) problems.push(...secretProblems(file));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  if (problems.length > 0) {
    for (const problem of problems) console.error(problem);
    return 1;
  }
  console.log("config: ok");
  return 0;
}

function workflowProblems(appRoot: string): string[] {
  const config = readYaml(join(appRoot, "trio.config.yaml"));
  const version = typeof config.trio === "string" ? config.trio : "";
  const file = join(appRoot, ".github/workflows/gate.yml");
  if (!existsSync(file)) {
    return ["Fix: .github/workflows/gate.yml must call the trio reusable gate workflow."];
  }
  const text = readFileSync(file, "utf8");
  const lines = text.split("\n").filter((line) => /^\s*uses:\s*/.test(line));
  const line = lines[0] ?? "";
  const match = /^\s*uses:\s+(gwasan\/trio\/\.github\/workflows\/gate-reusable\.yml)@([0-9a-f]{40})\s+# v([0-9]+\.[0-9]+\.[0-9]+)\s*$/.exec(line);
  if (lines.length !== 1 || match === null || match[3] !== version) {
    return ["Fix: .github/workflows/gate.yml must use gwasan/trio/.github/workflows/gate-reusable.yml pinned to the full commit SHA of v" + version + ", followed by # v" + version + ". Run trio upgrade. An app cannot replace or weaken the gate."];
  }
  return [];
}

function checkApp(appRoot: string): number {
  const trioRoot = trioRootFrom(import.meta.url);
  const platform = platformDriftProblems(appRoot, trioRoot);
  if (platform.length > 0) {
    for (const problem of platform) console.error(problem);
    return 1;
  }
  console.log("platform files: ok");

  const specProblems = specFrontMatterProblems(appRoot, trioRoot);
  if (specProblems.length > 0) {
    for (const problem of specProblems) console.error(problem);
    return 1;
  }
  console.log("specs: ok");

  const strict = checkStrict(appRoot);
  if (strict.length > 0) {
    for (const problem of strict) console.error(problem.message);
    return 1;
  }
  console.log("strict: ok");

  const tsc = packageBin("typescript", "tsc");
  const projects = [
    join(appRoot, "tsconfig.json"),
    ...(externalRepoOnlyWorkspace(appRoot)
      ? []
      : approvedTeams(appRoot).flatMap((team) => [
          join(appRoot, "apps", team, "api", "tsconfig.json"),
          join(appRoot, "apps", team, "web", "tsconfig.json"),
        ])),
  ];
  for (const project of projects) {
    console.log(`typecheck ${project.slice(appRoot.length + 1)}`);
    const status = run(process.execPath, [tsc, "--noEmit", "-p", project], appRoot);
    if (status !== 0) return status;
  }
  console.log("typecheck: every project passed");

  const areas = ["apps"].filter((area) => existsSync(join(appRoot, area)));
  if (areas.length > 0) {
    const depcruise = packageBin("dependency-cruiser", "depcruise");
    const status = run(
      process.execPath,
      [depcruise, "--config", join(trioRoot, "platform/lint/dependency-cruiser.cjs"), "--output-type", "err-long", ...areas],
      appRoot,
      { ...process.env, TRIO_CHECK_ROOT: appRoot },
    );
    if (status !== 0) return status;
  }

  if (runPackageTasks(appRoot, trioRoot) !== 0) return 1;

  if (configGate(trioRoot, appRoot) !== 0) return 1;

  const ownership = checkOwnership(appRoot);
  if (ownership.length > 0) {
    for (const problem of ownership) console.error(problem);
    return 1;
  }
  console.log("ownership: ok");

  const imports = dynamicBypassProblems(appRoot, trioRoot);
  if (imports.length > 0) {
    for (const problem of imports) console.error(problem);
    return 1;
  }
  console.log("imports: ok");

  const comments = commentProblems(appRoot);
  if (comments.length > 0) {
    for (const problem of comments) console.error(problem);
    return 1;
  }
  console.log("comments: ok");

  const drifted = scriptDriftProblems(appRoot);
  if (drifted.length > 0) {
    for (const problem of drifted) console.error(problem);
    return 1;
  }
  console.log("scripts: ok");

  const duplicates = duplicateSpecProblems(appRoot);
  if (duplicates.length > 0) {
    for (const problem of duplicates) console.error(problem);
    return 1;
  }
  try {
    const evidence = evidenceProblems(appRoot, evidenceEnv(appRoot));
    if (evidence.length > 0) {
      for (const problem of evidence) console.error(problem);
      return 1;
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "evidence check failed";
    if (!message.includes("no main ref")) {
      console.error(message);
      return 1;
    }
  }
  console.log("evidence: ok");

  const links = portalLinkProblems(appRoot);
  if (links.length > 0) {
    for (const problem of links) console.error(problem);
    return 1;
  }
  console.log("portal: ok");

  const workflow = workflowProblems(appRoot);
  if (workflow.length > 0) {
    for (const problem of workflow) console.error(problem);
    return 1;
  }
  console.log("workflow: ok");

  if (externalRepoOnlyWorkspace(appRoot)) {
    const boot = spawnSync(
      process.execPath,
      [...trioExecArgs(trioRoot, "dist/platform/gate/src/workspace-boot.js", "platform/gate/src/workspace-boot.ts"), appRoot],
      { cwd: appRoot, encoding: "utf8", timeout: 60_000, maxBuffer: 20 * 1024 * 1024 },
    );
    if (boot.status !== 0) {
      const output = `${boot.stdout ?? ""}${boot.stderr ?? ""}`.trim();
      if (output !== "") console.error(output);
      else console.error("Fix: the local workspace boot check failed.");
      return 1;
    }
    process.stdout.write(boot.stdout);
    console.log("workspace boot: ok");
  }

  const specs = globSync(["apps/*/web/tests/*.spec.ts"], { cwd: appRoot });
  if (specs.length === 0) {
    console.log("playwright: no screen specs");
  } else if (!existsSync(join(appRoot, "playwright.config.ts"))) {
    console.error("Fix: add playwright.config.ts. Screen specs must run under the gate reporter with retries 0.");
    return 1;
  } else {
    const playwright = packageBin("@playwright/test", "playwright");
    const status = run(process.execPath, [playwright, "test"], appRoot);
    if (status !== 0) return status;
  }

  if (pullRequest() && gitWorkTree(appRoot)) {
    const scope = runScopeCheck(appRoot, process.env);
    if (scope.length > 0) {
      for (const problem of scope) console.error(problem);
      return 1;
    }
    console.log("scope: ok");
  }
  console.log("check: ok");
  return 0;
}

function gitWorkTree(root: string): boolean {
  const probe = spawnSync("git", ["rev-parse", "--is-inside-work-tree"], { cwd: root, encoding: "utf8" });
  return probe.status === 0 && probe.stdout.trim() === "true";
}

function appPasswords(root: string): Record<string, string> {
  const overlay = readYaml(join(root, "trio.config.yaml"));
  const secrets = overlay.secrets;
  if (typeof secrets !== "object" || secrets === null || Array.isArray(secrets)) return {};
  const passwords = (secrets as Record<string, unknown>).team_passwords;
  if (typeof passwords !== "object" || passwords === null || Array.isArray(passwords)) return {};
  const values: Record<string, string> = {};
  for (const [key, value] of Object.entries(passwords)) {
    if (typeof value === "string") values[key] = value;
  }
  return values;
}

function evidenceEnv(root: string): NodeJS.ProcessEnv {
  if (gitWorkTree(root)) return process.env;
  const env = { ...process.env };
  delete env.BASE_SHA;
  delete env.HEAD_SHA;
  return env;
}

function pullRequest(): boolean {
  const value = process.env.PR_NUMBER;
  return value !== undefined && /^[0-9]+$/.test(value);
}

function selectedGateSteps(): readonly (typeof gateSteps)[number][] | undefined {
  const raw = process.env.TRIO_GATE_STEPS;
  if (raw === undefined || raw.trim() === "") return gateSteps;
  if (raw.trim() === "none") return [];
  const wanted = raw
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name !== "");
  if (wanted.length === 0) {
    console.error("Fix: TRIO_GATE_STEPS is empty.");
    return undefined;
  }
  const known = new Set(gateSteps.map((step) => step.name));
  const unknown = wanted.filter((name) => !known.has(name));
  if (unknown.length > 0) {
    console.error(`Fix: unknown gate step ${unknown.join(", ")}.`);
    return undefined;
  }
  const selected = new Set(wanted);
  return gateSteps.filter((step) => selected.has(step.name));
}

function shouldRunScope(): boolean {
  if (!pullRequest()) return false;
  const raw = process.env.TRIO_GATE_STEPS;
  if (raw === undefined || raw.trim() === "") return true;
  return process.env.TRIO_GATE_SCOPE === "1";
}

function checkFramework(root: string): number {
  const steps = selectedGateSteps();
  if (steps === undefined) return 1;
  for (const step of steps) {
    console.log(`step: ${step.name}`);
    const status = run(step.command, step.args, root);
    if (status !== 0) return status;
  }
  if (shouldRunScope()) {
    const scope = runScopeCheck(root, process.env);
    if (scope.length > 0) {
      for (const problem of scope) console.error(problem);
      return 1;
    }
    console.log("scope: ok");
  }
  console.log("check: ok");
  return 0;
}

export function check(dir: string): number {
  if (existsSync(join(dir, "trio.config.yaml")) && !existsSync(join(dir, "platform/gate/src/teams.ts"))) {
    return checkApp(dir);
  }
  if (existsSync(join(dir, "platform/gate/src/teams.ts"))) return checkFramework(dir);
  console.error("Fix: run trio check in an app created by create-trio, or in the trio repository.");
  return 1;
}

export function printVersion(): void {
  console.log(trioVersion(trioRootFrom(import.meta.url)));
}

if (isDirectRun(import.meta.url)) {
  process.exit(check(repoRoot(import.meta.url)));
}
