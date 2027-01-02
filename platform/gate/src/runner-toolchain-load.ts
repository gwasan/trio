import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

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
  readonly turbo: boolean;
  readonly lintModules: string;
  readonly playwrightBrowser: string;
  readonly playwrightVersion: string;
  readonly userNamespaces: boolean;
  readonly fontPackages: readonly string[];
  readonly setupScript: string;
  readonly testsJobEnv: readonly string[];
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

export function loadRunnerToolchain(root: string): RunnerToolchain {
  const path = join(root, DECLARATION_PATH);
  if (!existsSync(path)) throw new Error(`Fix: ${DECLARATION_PATH} is missing.`);
  return JSON.parse(readFileSync(path, "utf8")) as RunnerToolchain;
}
