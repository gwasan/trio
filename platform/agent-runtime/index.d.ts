export interface AcceptanceCheck {
  number: number;
  says: string;
  test: string;
}

export interface SpecDraft {
  why: string;
  checks: AcceptanceCheck[];
}

export interface DraftBox {
  drafts: SpecDraft[];
}

export interface MemoryFact {
  id: string;
  text: string;
}

export interface TeamMemory {
  remember(team: string, text: string): Promise<MemoryFact>;
  recall(team: string, query: string): Promise<MemoryFact[]>;
  forget(team: string, id: string): Promise<{ forgotten: boolean }>;
}

export interface EngineerTask {
  taskFile: string;
  repository: string;
  team: string;
  identifier: string;
  model: string;
  lastFailure: string;
  reportUrl?: string;
  repositoryUrl?: string;
  testsRequired: string;
}

export interface EngineerResult {
  branch: string;
  pullRequest: string;
  commit: string;
  usage?: { inputTokens: number; outputTokens: number };
}

export interface TesterTask {
  commit: string;
  repository: string;
  checks: AcceptanceCheck[];
}

export interface TesterCheckResult {
  number: number;
  result: "pass" | "fail";
}

export interface TesterResult {
  commit: string;
  verdict: "pass" | "fail";
  checks: TesterCheckResult[];
  evidence: string[];
}

export interface ContractServer {
  url: string;
  requests: unknown[];
  close(): Promise<void>;
}

export interface ReportingServer extends ContractServer {
  settled: Promise<void>;
}

export function handOff(options: { name: string; cardUrl: string; task: unknown }): Promise<string>;
export function parseResult<T>(text: string): T;
export function buildAgentCard(name: string, description: string, url: string, skill: string): {
  name: string;
  protocolVersion: string;
};
export function startContractServer(options: {
  name: string;
  description: string;
  skill: string;
  requests: unknown[];
  handle: (input: unknown) => unknown | Promise<unknown>;
}): Promise<ContractServer>;
export function startAgent(options: {
  name: string;
  description: string;
  skill: string;
  handle: (input: unknown) => Promise<unknown>;
  report?: (result: unknown) => void | Promise<void>;
}): Promise<ReportingServer>;
export function pullRequestUrl(repository: string, branch: string, sequence: number, repositoryUrl?: string): string;
export function engineerResult(
  input: unknown,
  sequence: { n: number },
  scope?: { team: string; repository: string },
  link?: { repositoryUrl?: string },
): EngineerResult;
export function testerResult(
  input: unknown,
  verdict: "pass" | "fail",
  writeEvidence: (commit: string, verdict: "pass" | "fail") => string,
  options?: { repository?: string },
): TesterResult;
export function createAdkChief(options: {
  team: string;
  model: object;
  memory: TeamMemory;
  drafts: DraftBox;
  request?: string;
  validate?: (checks: AcceptanceCheck[]) => void;
  lost?: (request: string, checks: AcceptanceCheck[]) => string[];
}): object;
export function runChiefTurn(agent: object, team: string, text: string): Promise<string>;
export class SqliteTeamMemory implements TeamMemory {
  constructor(filename: string);
  remember(team: string, text: string): Promise<MemoryFact>;
  recall(team: string, query: string): Promise<MemoryFact[]>;
  forget(team: string, id: string): Promise<{ forgotten: boolean }>;
  close(): void;
}
export function assertTeamName(team: string): void;

export interface ConfiguredRoutine {
  name: string;
  schedule: string;
  says: string;
}
export function cronMatches(schedule: string, date: Date): boolean;
export function dueRoutines(routines: readonly ConfiguredRoutine[], date: Date): ConfiguredRoutine[];

export const approvalActions: readonly ["spec", "deploy", "cross_team", "spend", "send", "delete"];
export type ApprovalAction = (typeof approvalActions)[number];
export interface ApprovalRecord {
  action: ApprovalAction;
  by: "owner";
}
export function requireOwnerYes(action: "send" | "delete", approval: ApprovalRecord | undefined): void;

export interface RuntimeWiring {
  chiefFramework: "google-adk";
  a2aProtocol: "0.3.0";
  memoryBackend: "sqlite";
}
export function wireRuntime(config: {
  agents: { chief_of_staff: { framework: string } };
  memory: { backend: string };
}): RuntimeWiring;

export function acceptTeamChat(team: string, text: string): string;
