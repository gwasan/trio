import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

import { oasdiffBin } from "./check-openapi.ts";
import { gitleaksBinary } from "./check-secrets.ts";
import { isDirectRun } from "./is-main.ts";
import { repoRoot } from "./repo-root.ts";
import { fontPackageInstalled, fontProblems, loadRunnerToolchain, probeFonts, userNamespacesAvailable } from "./runner-toolchain.ts";



function run(command: string, args: readonly string[], cwd: string): void {
  const result = spawnSync(command, [...args], { cwd, encoding: "utf8", stdio: "inherit" });
  if (result.status !== 0) {
    throw new Error(`Fix: ${command} ${args.join(" ")} failed during runner toolchain setup.`);
  }
}

function dropMicrosoftAptSources(): void {
  const dir = "/etc/apt/sources.list.d";
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    const file = join(dir, name);
    const text = spawnSync("grep", ["-q", "packages.microsoft.com", file], { encoding: "utf8" });
    if (text.status === 0) run("sudo", ["rm", "-f", file], process.cwd());
  }
}

function installPython(root: string, venvPackage: string): void {
  dropMicrosoftAptSources();
  run("sudo", ["apt-get", "update"], root);
  run("sudo", ["apt-get", "install", "-y", "python3", venvPackage], root);
}

function sysctlValue(name: string): string | undefined {
  const result = spawnSync("sysctl", ["-n", name], { encoding: "utf8" });
  if (result.status !== 0) return undefined;
  const value = String(result.stdout ?? "").trim();
  return value === "" ? undefined : value;
}

function enableUserNamespaces(): void {
  if (userNamespacesAvailable()) return;
  const settings: ReadonlyArray<readonly [string, string]> = [
    ["kernel.apparmor_restrict_unprivileged_userns", "0"],
    ["kernel.unprivileged_userns_clone", "1"],
  ];
  for (const [name, value] of settings) {
    const current = sysctlValue(name);
    if (current === undefined || current === value) continue;
    run("sudo", ["sysctl", "-w", `${name}=${value}`], process.cwd());
  }
  if (!userNamespacesAvailable()) {
    throw new Error("Fix: unprivileged user namespaces are required.");
  }
}

function installFontPackages(root: string, packages: readonly string[]): void {
  const missing = ["fontconfig", ...packages].filter((name) => !fontPackageInstalled(name));
  if (missing.length === 0) return;
  dropMicrosoftAptSources();
  run("sudo", ["apt-get", "update"], root);
  run("sudo", ["env", "DEBIAN_FRONTEND=noninteractive", "apt-get", "install", "-y", ...missing], root);
  run("fc-cache", [], root);
}

export function setupRunnerToolchain(root: string): void {
  const declaration = loadRunnerToolchain(root);
  if (declaration.userNamespaces) enableUserNamespaces();
  installFontPackages(root, declaration.fontPackages);
  if (process.env.AWS_REGION === undefined || process.env.AWS_REGION === "") {
    process.env.AWS_REGION = declaration.awsRegion;
  }
  const schema = join(root, ".venv/bin/check-jsonschema");
  if (!existsSync(schema)) {
    const venv = join(root, ".venv");
    const python = spawnSync("python3", ["--version"], { encoding: "utf8" });
    const created = python.status === 0
      ? spawnSync("python3", ["-m", "venv", venv], { cwd: root, encoding: "utf8" })
      : python;
    if (created.status !== 0) {
      rmSync(venv, { recursive: true, force: true });
      installPython(root, declaration.pythonVenvPackage);
      run("python3", ["-m", "venv", venv], root);
    }
    run(join(root, ".venv/bin/pip"), ["install", "-r", join(root, declaration.pythonRequirements)], root);
  }
  oasdiffBin();
  gitleaksBinary();
  const turbo = join(root, "node_modules", ".bin", "turbo");
  if (declaration.turbo && !existsSync(turbo)) {
    run("pnpm", ["install", "--frozen-lockfile"], root);
  }
  const browsers = spawnSync("pnpm", ["exec", "playwright", "install", declaration.playwrightBrowser], {
    cwd: root,
    encoding: "utf8",
    stdio: "inherit",
  });
  if (browsers.status !== 0) {
    throw new Error(`Fix: Playwright ${declaration.playwrightBrowser} install failed.`);
  }
}

if (isDirectRun(import.meta.url)) {
  try {
    const root = repoRoot(import.meta.url);
    setupRunnerToolchain(root);
    const declaration = loadRunnerToolchain(root);
    const problems = fontProblems(declaration, probeFonts(declaration.fontPackages));
    if (problems.length > 0) throw new Error(problems.join("\n"));
    console.log("runner-toolchain setup: ok");
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Fix: runner toolchain setup failed.");
    process.exit(1);
  }
}
