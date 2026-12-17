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
  saveMachine(team: string, identifier: string, record: string): void;
  loadMachine(team: string, identifier: string): string | undefined;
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
  saveMachine(team: string, identifier: string, record: string): void;
  loadMachine(team: string, identifier: string): string | undefined;
  close(): void;
}
export function assertTeamName(team: string): void;

export interface ConfiguredRoutine {
  name: string;
  schedule: string;
  says: string;
}
export function assertCron(schedule: string): void;
export function routineSettingsError(entry: Record<string, unknown>): string | undefined;
export function cronMatches(schedule: string, date: Date): boolean;
export function nextCron(schedule: string, afterMs: number): number;
export function dueRoutines(routines: readonly ConfiguredRoutine[], date: Date): ConfiguredRoutine[];

export const approvalActions: readonly ["spec", "deploy", "cross_team", "spend", "send", "delete"];
export type ApprovalAction = (typeof approvalActions)[number];
export interface ApprovalRecord {
  action: ApprovalAction;
  by: "owner";
}
export function requireOwnerYes(action: "send" | "delete", approval: ApprovalRecord | undefined): void;
export function send(message: string, approval: ApprovalRecord | undefined): string;
export function deleteRecord(id: string, approval: ApprovalRecord | undefined): string;

export interface RuntimeWiring {
  chiefFramework: "google-adk";
  a2aProtocol: "0.3.0";
  memoryBackend: "sqlite";
}
export function wireRuntime(config: {
  agents: { chief_of_staff: { framework: string } };
  memory: { backend: string };
}): RuntimeWiring;

export interface TrioConfig {
  agents: { chief_of_staff: { framework: string } };
  memory: { backend: string };
}
export function loadTrioConfig(file: string): TrioConfig;
export function loadTeamRoutines(file: string): ConfiguredRoutine[];
export function startRuntime(start: string): RuntimeWiring;

export function acceptTeamChat(team: string, text: string, model?: object): Promise<string>;

export const ENGINEER_BRIEF: string;
export interface OpenHandsLaunch {
  command: string;
  args: string[];
  env: Record<string, string>;
  prompt: string;
  container: string;
}
export function openHandsLaunch(options: {
  model: string;
  profile: string;
  region: string;
  promptFile: string;
  taskFile: string;
  team: string;
  lastFailure: string;
  taskId: string;
  repositoryDir: string;
  token: string;
}): OpenHandsLaunch;

export const DOCKER_FIX: string;
export function requireDocker(present: boolean): void;
export function dockerDaemonRunning(): boolean;
export type SpecAttempt = "written" | "retry" | "escalate" | "stall";
export function specAttemptOutcome(input: {
  claimedWritten: boolean;
  fileExists: boolean;
  rung: number;
  ladderLength: number;
}): SpecAttempt;
export function claimsWrittenSpec(text: string): boolean;
export function specFileReady(root: string, team: string, identifier: string): boolean;

export const PROTOTYPE_ESCAPES: readonly string[];
export const PROTOTYPE_ESCAPE_NAMES: ReadonlySet<string>;

export class ConfigBoundaryError extends Error {
  constructor(message: string);
}
export interface ConfigMap {
  items: readonly {
    key: { value: unknown; range?: readonly number[] | null } | null;
    value: unknown;
  }[];
}
export interface ParsedConfig {
  errors: string[];
  node: ConfigMap | null;
  value: unknown;
}
export function asConfigMap(value: unknown): ConfigMap | null;
export function formatConfigError(error: {
  file: string;
  path: string;
  line: number;
  column: number;
  rule: string;
}): string;
export function renderConfigFailure(error: unknown): string;
export function parseConfigText(file: string, text: string): ParsedConfig;
export function unknownKeyErrors(
  file: string,
  text: string,
  node: ConfigMap | null,
  allowed: ReadonlySet<string>,
  parent: string,
  rule: string,
): string[];
export function mapChild(node: ConfigMap | null, key: string): ConfigMap | null;
export function keyPosition(text: string, node: ConfigMap | null, key: string): { line: number; column: number };
export declare const BUILT_IN_ADAPTERS: readonly ["bedrock", "openai-compatible"];
export type BuiltInAdapter = (typeof BUILT_IN_ADAPTERS)[number];
export function isBuiltInAdapter(value: string): value is BuiltInAdapter;
export function isModulePath(value: string): boolean;
export function isRegisteredProvider(provider: string, configured: Iterable<string>): boolean;
