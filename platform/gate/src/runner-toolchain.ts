import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { parse } from "yaml";

import { OASDIFF_ARCHIVES, OASDIFF_VERSION } from "./check-openapi.ts";
import { GITLEAKS_SHA256, GITLEAKS_VERSION } from "./check-secrets.ts";

export const DECLARATION_PATH = "config/runner-toolchain.json";

export type RunnerToolchain = {
  readonly node: string;
  readonly pnpm: string;
  readonly python: string;
  readonly pythonVenvPackage: string;
  readonly pythonRequirements: string;
  readonly checkJsonschema: string;
  readonly awsRegion: string;
  readonly forbiddenEnv: readonly string[];
  readonly docker: boolean;
  readonly gitWritable: boolean;
  readonly playwrightBrowser: string;
  readonly playwrightVersion: string;
  readonly setupScript: string;
  readonly oasdiff: {
    readonly version: string;
    readonly "linux-x64": { readonly asset: string; readonly sha256: string };
    readonly "linux-arm64": { readonly asset: string; readonly sha256: string };
  };
  readonly gitleaks: {
    readonly version: string;
    readonly asset: string;
    readonly sha256: string;
  };
};

export type ToolchainProbe = {
  readonly nodeVersion: string;
  readonly pnpmVersion: string;
  readonly pythonVersion: string | undefined;
  readonly checkJsonschema: boolean;
  readonly awsRegion: string;
  readonly credentialNames: readonly string[];
  readonly docker: boolean;
  readonly gitWritable: boolean;
  readonly oasdiff: boolean;
  readonly gitleaks: boolean;
  readonly playwrightChromium: boolean;
};

export function loadRunnerToolchain(root: string): RunnerToolchain {
  const path = join(root, DECLARATION_PATH);
  if (!existsSync(path)) throw new Error(`Fix: ${DECLARATION_PATH} is missing.`);
  return JSON.parse(readFileSync(path, "utf8")) as RunnerToolchain;
}

export function declarationPinProblems(declaration: RunnerToolchain): string[] {
  const problems: string[] = [];
  if (declaration.oasdiff.version !== OASDIFF_VERSION) {
    problems.push(`Fix: ${DECLARATION_PATH} oasdiff version ${declaration.oasdiff.version} does not match the pinned ${OASDIFF_VERSION}.`);
  }
  for (const key of ["linux-x64", "linux-arm64"] as const) {
    const declared = declaration.oasdiff[key];
    const pinned = OASDIFF_ARCHIVES[key];
    if (pinned === undefined || declared.sha256 !== pinned.sha256 || declared.asset !== pinned.asset) {
      problems.push(`Fix: ${DECLARATION_PATH} oasdiff ${key} pin does not match the OpenAPI check.`);
    }
  }
  if (declaration.gitleaks.version !== GITLEAKS_VERSION || declaration.gitleaks.sha256 !== GITLEAKS_SHA256) {
    problems.push(`Fix: ${DECLARATION_PATH} gitleaks pin does not match the secrets check.`);
  }
  return problems;
}

function major(version: string): string {
  return version.replace(/^v/, "").split(".")[0] ?? "";
}

export function preflightProblems(declaration: RunnerToolchain, probe: ToolchainProbe): string[] {
  const problems: string[] = [];
  if (major(probe.nodeVersion) !== declaration.node) {
    problems.push(`Fix: Node ${declaration.node} is required. This machine has ${probe.nodeVersion || "no Node"}.`);
  }
  if (probe.pnpmVersion !== declaration.pnpm) {
    problems.push(`Fix: pnpm ${declaration.pnpm} is required. This machine has ${probe.pnpmVersion || "no pnpm"}.`);
  }
  if (probe.pythonVersion === undefined || major(probe.pythonVersion) !== declaration.python) {
    problems.push(`Fix: Python ${declaration.python} is required. Install Python 3 and ${declaration.pythonVenvPackage}.`);
  }
  if (!probe.checkJsonschema) {
    problems.push(`Fix: check-jsonschema ${declaration.checkJsonschema} is missing. Run the runner toolchain setup.`);
  }
  if (probe.awsRegion !== declaration.awsRegion) {
    problems.push(`Fix: AWS_REGION must be ${declaration.awsRegion} with no cloud credentials.`);
  }
  if (probe.credentialNames.length > 0) {
    problems.push(`Fix: runner toolchain credentials must stay unset: ${probe.credentialNames.join(", ")}.`);
  }
  if (declaration.docker && !probe.docker) {
    problems.push("Fix: Docker is required for the runner toolchain.");
  }
  if (declaration.gitWritable && !probe.gitWritable) {
    problems.push("Fix: .git must be writable for the runner toolchain.");
  }
  if (!probe.oasdiff) {
    problems.push(`Fix: oasdiff ${declaration.oasdiff.version} is missing from the pinned tool cache.`);
  }
  if (!probe.gitleaks) {
    problems.push(`Fix: gitleaks ${declaration.gitleaks.version} is missing from the pinned tool cache.`);
  }
  if (!probe.playwrightChromium) {
    problems.push(`Fix: Playwright ${declaration.playwrightBrowser} ${declaration.playwrightVersion} is missing.`);
  }
  return problems;
}

function commandVersion(command: string, args: readonly string[]): string | undefined {
  const result = spawnSync(command, [...args], { encoding: "utf8" });
  if (result.status !== 0) return undefined;
  return String(result.stdout ?? "").trim();
}

function gitWritable(root: string): boolean {
  const probe = join(root, ".git", ".trio-toolchain-write");
  try {
    writeFileSync(probe, "ok\n");
    unlinkSync(probe);
    return true;
  } catch {
    return false;
  }
}

function playwrightChromiumPresent(): boolean {
  const base = process.env.PLAYWRIGHT_BROWSERS_PATH && process.env.PLAYWRIGHT_BROWSERS_PATH !== ""
    ? process.env.PLAYWRIGHT_BROWSERS_PATH
    : join(homedir(), ".cache", "ms-playwright");
  if (!existsSync(base)) return false;
  return readdirSync(base).some((name) => name.startsWith("chromium"));
}

export function probeRunnerToolchain(root: string, declaration: RunnerToolchain, env: NodeJS.ProcessEnv = process.env): ToolchainProbe {
  const python = commandVersion("python3", ["--version"]);
  const schema = join(root, ".venv/bin/check-jsonschema");
  const oasdiffKey = `${process.platform}-${process.arch}`;
  const oasdiffCache = join(homedir(), ".cache", "trio", `oasdiff-${declaration.oasdiff.version}-${oasdiffKey}`);
  const gitleaks = join(homedir(), ".cache", "trio", `gitleaks-${declaration.gitleaks.version}`, "gitleaks");
  const docker = spawnSync("docker", ["info"], { encoding: "utf8", timeout: 10_000 });
  return {
    nodeVersion: commandVersion(process.execPath, ["--version"]) ?? "",
    pnpmVersion: commandVersion("pnpm", ["--version"]) ?? "",
    pythonVersion: python?.replace(/^Python\s+/, ""),
    checkJsonschema: existsSync(schema),
    awsRegion: env.AWS_REGION ?? "",
    credentialNames: declaration.forbiddenEnv.filter((name) => (env[name] ?? "") !== ""),
    docker: docker.status === 0,
    gitWritable: gitWritable(root),
    oasdiff: existsSync(oasdiffCache),
    gitleaks: existsSync(gitleaks),
    playwrightChromium: playwrightChromiumPresent(),
  };
}

type WorkflowJob = {
  readonly steps?: readonly {
    readonly uses?: string;
    readonly run?: string;
    readonly with?: Record<string, unknown>;
    readonly env?: Record<string, unknown>;
  }[];
  readonly env?: Record<string, unknown>;
};

function testsJob(workflowText: string): WorkflowJob {
  const parsed = parse(workflowText) as { jobs?: Record<string, WorkflowJob> };
  const job = parsed.jobs?.tests;
  if (job === undefined) throw new Error("Fix: .github/workflows/gate.yml has no tests job.");
  return job;
}

function stepText(job: WorkflowJob): string {
  return (job.steps ?? [])
    .map((step) => `${step.uses ?? ""}\n${step.run ?? ""}\n${JSON.stringify(step.with ?? {})}\n${JSON.stringify(step.env ?? {})}`)
    .join("\n");
}

function installedNames(text: string): string[] {
  const names = new Set<string>();
  for (const match of text.matchAll(/apt-get install -y ([^\n]+)/g)) {
    for (const name of (match[1] ?? "").split(/\s+/)) {
      if (name !== "" && name !== "-y") names.add(name);
    }
  }
  for (const match of text.matchAll(/pip install ([^\n]+)/g)) {
    names.add((match[1] ?? "").trim());
  }
  if (/playwright install/.test(text)) names.add("playwright");
  if (/setup-runner-toolchain/.test(text)) names.add("setup-runner-toolchain");
  return [...names].sort();
}

export function declaredSetupNames(declaration: RunnerToolchain): string[] {
  return [
    declaration.pythonVenvPackage,
    declaration.pythonRequirements,
    "playwright",
    "setup-runner-toolchain",
  ].sort();
}

export function ciDivergenceProblems(workflowText: string, declaration: RunnerToolchain): string[] {
  const problems = declarationPinProblems(declaration);
  const job = testsJob(workflowText);
  const text = stepText(job);
  const node = (job.steps ?? []).find((step) => (step.uses ?? "").includes("setup-node"));
  const pnpm = (job.steps ?? []).find((step) => (step.uses ?? "").includes("pnpm/action-setup"));
  const nodeVersion = String(node?.with?.["node-version"] ?? "");
  const pnpmVersion = String(pnpm?.with?.version ?? "");
  if (nodeVersion !== declaration.node) {
    problems.push(`Fix: CI tests job Node ${nodeVersion || "missing"} does not match ${DECLARATION_PATH} Node ${declaration.node}.`);
  }
  if (pnpmVersion !== declaration.pnpm) {
    problems.push(`Fix: CI tests job pnpm ${pnpmVersion || "missing"} does not match ${DECLARATION_PATH} pnpm ${declaration.pnpm}.`);
  }
  if (!text.includes(declaration.setupScript) && !text.includes("setup-runner-toolchain")) {
    problems.push(`Fix: CI tests job does not run ${declaration.setupScript}.`);
  }
  const jobEnv = { ...(job.env ?? {}) };
  for (const step of job.steps ?? []) Object.assign(jobEnv, step.env ?? {});
  if (String(jobEnv.AWS_REGION ?? "") !== declaration.awsRegion) {
    problems.push(`Fix: CI tests job AWS_REGION does not match ${DECLARATION_PATH} (${declaration.awsRegion}).`);
  }
  for (const name of declaration.forbiddenEnv) {
    if (jobEnv[name] !== undefined && String(jobEnv[name]) !== "") {
      problems.push(`Fix: CI tests job sets ${name}. The runner toolchain declares no cloud credentials.`);
    }
  }
  const declared = new Set(declaredSetupNames(declaration));
  const installed = installedNames(text);
  for (const name of installed) {
    if (!declared.has(name) && name !== "python3-venv") {
      problems.push(`Fix: CI tests job installs ${name}, which ${DECLARATION_PATH} does not declare.`);
    }
  }
  for (const name of declared) {
    if (!installed.includes(name) && !(name === declaration.pythonVenvPackage && text.includes("setup-runner-toolchain"))) {
      if (name === "playwright" && text.includes("playwright install")) continue;
      if (name === "setup-runner-toolchain" && text.includes("setup-runner-toolchain")) continue;
      if (name === declaration.pythonRequirements && text.includes("setup-runner-toolchain")) continue;
      if (name === declaration.pythonVenvPackage && text.includes("setup-runner-toolchain")) continue;
      problems.push(`Fix: ${DECLARATION_PATH} declares ${name}, which the CI tests job does not install.`);
    }
  }
  if (declaration.docker && /docker:\s*false/.test(workflowText)) {
    problems.push("Fix: CI disables Docker, but the runner toolchain requires Docker.");
  }
  return problems;
}
