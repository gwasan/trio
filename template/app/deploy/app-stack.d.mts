export const SMOKE_CHAT_MESSAGE: string;
export function nextConfigSource(team: string, basePath: string): string;
export function localAppTeams(root: string, teams: readonly string[]): string[];
export function renderStack(input: {
  appName: string;
  teams: readonly string[];
  appTeams?: readonly string[];
  host: string;
  region: string;
  modelId: string;
}): { compose: string; caddyfile: string };
export function smokeChecklist(teams: readonly string[], appTeams?: readonly string[]): string[];
export function probeDeployment(input: {
  passwords?: Record<string, string>;
  baseUrl: string;
  teams: readonly string[];
  appTeams?: readonly string[];
  fetchImpl: (url: string, init?: RequestInit) => Promise<{
    ok: boolean;
    status: number;
    headers?: { get(name: string): string | null };
    text(): Promise<string>;
  }>;
  message?: string;
  timeoutMs?: number;
  onCheck?: (check: { label: string; ok: boolean; detail: string }) => void;
}): Promise<Array<{ label: string; ok: boolean; detail: string }>>;
export function smokeProblems(checks: readonly { label: string; ok: boolean; detail: string }[]): string[];
