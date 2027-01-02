import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

import { parse } from "yaml";

import { DECLARATION_PATH, loadRunnerToolchain, type RunnerToolchain } from "./runner-toolchain-load.ts";

export { DECLARATION_PATH, loadRunnerToolchain, type RunnerToolchain };

export type ToolchainProbe = {
  readonly nodeVersion: string;
  readonly pnpmVersion: string;
  readonly pythonVersion: string | undefined;
  readonly checkJsonschema: boolean;
  readonly awsRegion: string;
  readonly credentialNames: readonly string[];
  readonly docker: boolean;
  readonly gitWritable: boolean;
  readonly turbo: boolean;
  readonly lintModules: boolean;
  readonly oasdiff: boolean;
  readonly gitleaks: boolean;
  readonly playwrightChromium: boolean;
  readonly userNamespaces: boolean;
  readonly fonts: FontProbe;
};

export type FontProbe = {
  readonly present: readonly string[];
  readonly systemUi: string;
  readonly sansSerif: string;
  readonly listed: number;
};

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
  if (declaration.turbo && !probe.turbo) {
    problems.push("Fix: turbo is missing. Install the repository dependencies so the runner toolchain matches CI.");
  }
  if (!probe.lintModules) {
    problems.push(`Fix: lint modules are missing from ${declaration.lintModules}.`);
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
  if (declaration.userNamespaces && !probe.userNamespaces) {
    problems.push("Fix: unprivileged user namespaces are required.");
  }
  problems.push(...fontProblems(declaration, probe.fonts));
  return problems;
}

export function fontProblems(declaration: RunnerToolchain, fonts: FontProbe): string[] {
  const problems: string[] = [];
  const missing = declaration.fontPackages.filter((name) => !fonts.present.includes(name));
  if (missing.length > 0) {
    problems.push(`Fix: declared font packages are missing: ${missing.join(", ")}. Run pnpm runner-toolchain:setup.`);
  }
  if (fonts.systemUi === "") problems.push("Fix: fc-match system-ui resolved to no font. Install fontconfig and the declared font packages.");
  if (fonts.sansSerif === "") problems.push("Fix: fc-match sans-serif resolved to no font. Install fontconfig and the declared font packages.");
  if (fonts.listed === 0) problems.push("Fix: fc-list found no fonts. Install fontconfig and the declared font packages.");
  return problems;
}

function fontCommand(command: string, args: readonly string[], env: NodeJS.ProcessEnv): string {
  const result = spawnSync(command, [...args], { encoding: "utf8", env, maxBuffer: 64 * 1024 * 1024 });
  return result.status === 0 ? String(result.stdout ?? "").trim() : "";
}

export function fontPackageInstalled(name: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return fontCommand("dpkg-query", ["-W", "-f=${Status}", name], env).endsWith(" ok installed");
}

export function probeFonts(packages: readonly string[], env: NodeJS.ProcessEnv = process.env): FontProbe {
  const listed = new Set(
    fontCommand("fc-list", [], env)
      .split("\n")
      .map((line) => (line.split(": ")[0] ?? "").trim())
      .filter((file) => file !== ""),
  );
  return {
    present: packages.filter(
      (name) => fontPackageInstalled(name, env) && fontCommand("dpkg-query", ["-L", name], env).split("\n").some((file) => listed.has(file.trim())),
    ),
    systemUi: fontCommand("fc-match", ["system-ui"], env),
    sansSerif: fontCommand("fc-match", ["sans-serif"], env),
    listed: listed.size,
  };
}

export function userNamespacesAvailable(): boolean {
  const probe = spawnSync("unshare", ["-Urm", "--propagation", "unchanged", "true"], { encoding: "utf8" });
  return probe.status === 0;
}

function commandVersion(command: string, args: readonly string[]): string | undefined {
  const result = spawnSync(command, [...args], { encoding: "utf8" });
  if (result.status !== 0) return undefined;
  return String(result.stdout ?? "").trim();
}

export function resolveGitDir(root: string): string | undefined {
  const parsed = spawnSync("git", ["-C", root, "rev-parse", "--git-dir"], { encoding: "utf8" });
  if (parsed.status === 0) {
    const value = String(parsed.stdout ?? "").trim();
    if (value !== "") return isAbsolute(value) ? value : resolve(root, value);
  }
  const marker = join(root, ".git");
  if (!existsSync(marker)) return undefined;
  if (lstatSync(marker).isDirectory()) return marker;
  const text = readFileSync(marker, "utf8").trim();
  const match = /^gitdir:\s*(.+)$/.exec(text);
  if (match === null || match[1] === undefined) return undefined;
  return isAbsolute(match[1]) ? match[1] : resolve(root, match[1]);
}

export function gitWritable(root: string): boolean {
  const gitDir = resolveGitDir(root);
  if (gitDir === undefined || !existsSync(gitDir) || !statSync(gitDir).isDirectory()) return false;
  const probe = join(gitDir, ".trio-toolchain-write");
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

function turboPresent(root: string): boolean {
  if (commandVersion("turbo", ["--version"]) !== undefined) return true;
  return existsSync(join(root, "node_modules", ".bin", "turbo")) || existsSync(join(root, "node_modules", "turbo", "package.json"));
}

function lintModulesPresent(root: string, declaration: RunnerToolchain, env: NodeJS.ProcessEnv): boolean {
  const configured = env.TRIO_LINT_MODULES && env.TRIO_LINT_MODULES !== ""
    ? env.TRIO_LINT_MODULES
    : join(root, declaration.lintModules);
  return existsSync(join(configured, "eslint", "package.json")) && existsSync(join(configured, "eslint-plugin-playwright", "package.json"));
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
    turbo: turboPresent(root),
    lintModules: lintModulesPresent(root, declaration, env),
    oasdiff: existsSync(oasdiffCache),
    gitleaks: existsSync(gitleaks),
    playwrightChromium: playwrightChromiumPresent(),
    userNamespaces: userNamespacesAvailable(),
    fonts: probeFonts(declaration.fontPackages, env),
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

function jobNamed(workflowText: string, name: string): WorkflowJob {
  const parsed = parse(workflowText) as { jobs?: Record<string, WorkflowJob> };
  const job = parsed.jobs?.[name];
  if (job === undefined) throw new Error(`Fix: .github/workflows/gate.yml has no ${name} job.`);
  return job;
}

function testsJob(workflowText: string): WorkflowJob {
  return jobNamed(workflowText, "tests");
}

function setupRunsBeforeGate(job: WorkflowJob): boolean {
  const steps = job.steps ?? [];
  const setup = steps.findIndex((step) => (step.run ?? "").includes("setup-runner-toolchain"));
  const gate = steps.findIndex((step) => (step.run ?? "").trim() === "pnpm gate");
  return setup >= 0 && gate >= 0 && setup < gate;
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
    ...declaration.fontPackages,
  ].sort();
}

function matchesDeclared(value: string, declared: string, outputName: string): boolean {
  if (value === declared) return true;
  return value.includes(`steps.toolchain.outputs.${outputName}`);
}

export function ciDivergenceProblems(workflowText: string, declaration: RunnerToolchain): string[] {
  const problems: string[] = [];
  const job = testsJob(workflowText);
  const text = stepText(job);
  const node = (job.steps ?? []).find((step) => (step.uses ?? "").includes("setup-node"));
  const pnpm = (job.steps ?? []).find((step) => (step.uses ?? "").includes("pnpm/action-setup"));
  const nodeVersion = String(node?.with?.["node-version"] ?? "");
  const pnpmVersion = String(pnpm?.with?.version ?? "");
  if (!matchesDeclared(nodeVersion, declaration.node, "node")) {
    problems.push(`Fix: CI tests job Node ${nodeVersion || "missing"} does not match ${DECLARATION_PATH} Node ${declaration.node}.`);
  }
  if (!matchesDeclared(pnpmVersion, declaration.pnpm, "pnpm")) {
    problems.push(`Fix: CI tests job pnpm ${pnpmVersion || "missing"} does not match ${DECLARATION_PATH} pnpm ${declaration.pnpm}.`);
  }
  if (!text.includes(declaration.setupScript) && !text.includes("setup-runner-toolchain")) {
    problems.push(`Fix: CI tests job does not run ${declaration.setupScript}.`);
  }
  if (!text.includes("export-runner-toolchain")) {
    problems.push(`Fix: CI tests job does not read ${DECLARATION_PATH}.`);
  }
  const jobEnv = { ...(job.env ?? {}) };
  for (const step of job.steps ?? []) Object.assign(jobEnv, step.env ?? {});
  const aws = String(jobEnv.AWS_REGION ?? "");
  if (!matchesDeclared(aws, declaration.awsRegion, "awsRegion")) {
    problems.push(`Fix: CI tests job AWS_REGION does not match ${DECLARATION_PATH} (${declaration.awsRegion}).`);
  }
  for (const name of declaration.forbiddenEnv) {
    if (jobEnv[name] !== undefined && String(jobEnv[name]) !== "") {
      problems.push(`Fix: CI tests job sets ${name}. The runner toolchain declares no cloud credentials.`);
    }
  }
  const declaredEnv = new Set(declaration.testsJobEnv);
  for (const name of Object.keys(jobEnv)) {
    if (!declaredEnv.has(name)) {
      problems.push(`Fix: CI tests job sets ${name}, which ${DECLARATION_PATH} does not declare.`);
    }
  }
  for (const name of declaration.testsJobEnv) {
    if (jobEnv[name] === undefined) {
      problems.push(`Fix: ${DECLARATION_PATH} declares ${name}, which the CI tests job does not set.`);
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
      if (declaration.fontPackages.includes(name) && text.includes("setup-runner-toolchain")) continue;
      problems.push(`Fix: ${DECLARATION_PATH} declares ${name}, which the CI tests job does not install.`);
    }
  }
  if (declaration.docker && /docker:\s*false/.test(workflowText)) {
    problems.push("Fix: CI disables Docker, but the runner toolchain requires Docker.");
  }
  for (const name of ["tests", "browser"]) {
    if (!setupRunsBeforeGate(jobNamed(workflowText, name))) {
      problems.push(`Fix: CI ${name} job does not run the runner toolchain setup before the gate.`);
    }
  }
  const cache = (job.steps ?? []).find((step) => String(step.with?.key ?? "").includes("ms-playwright") || String(step.with?.key ?? "").includes("playwrightCacheKey"));
  const cacheKey = String(cache?.with?.key ?? "");
  const expectedKey = `ms-playwright-${declaration.playwrightBrowser}-${declaration.playwrightVersion}`;
  if (cacheKey !== "" && !matchesDeclared(cacheKey, expectedKey, "playwrightCacheKey")) {
    problems.push(`Fix: CI tests job Playwright cache key ${cacheKey} does not match ${DECLARATION_PATH}.`);
  }
  return problems;
}
