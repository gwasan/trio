export type BootResult = {
  installError: string | null;
  downloads: string[];
  pinnedExists: boolean;
  pinnedMode: string | null;
  pinnedSha: string | null;
  stockLinksToPinned: boolean;
  effective: string;
  hasCheck: boolean;
  checks: { ok: boolean; message: string }[];
  ups: number;
  checksBeforeUp: number;
  standInSha: string;
  exports: Record<string, string>;
};

export const BUILDX_RELEASE: { version: string; arm64: string; amd64: string };

export function readTemplate(): string;
export function readCompute(): string;
export function renderUserData(template: string, compute: string): string;
export function renderedExports(rendered: string): Record<string, string>;
export function versionAtLeast(text: string, minimum?: [number, number, number]): boolean;
export function oldUserDataFrom(template: string, compute: string): { template: string; compute: string };
export function bootPlugins(options: {
  rendered: string;
  machine: string;
  workDir: string;
  stockVersion?: string;
  tamperBuildx?: boolean;
  reported?: string;
  standInPins?: boolean;
}): BootResult;
export function pinnedBuildxProblems(rendered: string): string[];
export function deployBuildxHolds(rendered: string, machine: string, workDir: string, stockVersion?: string): boolean;
export function buildxCheckHolds(rendered: string, machine: string, workDir: string, reported: string): boolean;
export function oldDeployBuildxHolds(rendered: string, machine: string, workDir: string): boolean;
