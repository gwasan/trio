import type { AgentSettings, RuntimeConfig } from "../config.js";
import type { TeamMemory } from "../memory.js";
import { ModelAdapter, isModelCallError } from "../model/adapter.js";
import { createBedrockClient, isBedrockCredentialsError } from "../model/aws-client.js";
import { RegistryClient, createProviderRegistry } from "../model/registry.js";
import { SpendMeter, isSpendCapError, isUnmeteredCallError } from "../model/spend.js";
import type { BedrockConverseClient } from "../model/types.js";
import { claimsWrittenSpec, nextCron, specAttemptOutcome, specFileReady, startRuntime } from "@trio/runtime";

import { appendFileSync, DueScheduler, fileURLToPath, mkdirSync, nodeSchedule, path, readAt, rmSync, runCommand, type ScheduleFn } from "../scheduler.js";
import {
  IllegalMoveError,
  markStalled,
  move,
  moveMessage,
  type FailureCounts,
  type Trigger,
  type WorkItem,
} from "../state-machine.js";
import { handOff, parseResult } from "../a2a/handoff.js";
import type { EngineerResult, EngineerTask, TesterResult } from "../a2a/stub-server.js";
import { reportTesterVerdict } from "../tester-status.js";
import { machineRecord, specRelativePath, validateChecks, writeWorkItem, type AcceptanceCheck } from "../work-item.js";
import { createChiefAgent, runChiefTurn, type DraftBox } from "./agent.js";

function eventText(event: WakeEvent): string {
  if (event.kind === "github") return "";
  return event.text;
}

/** The provider's own first line. The request text is left out. */
function diagnosis(error: unknown, request: string): string {
  const parts: string[] = [];
  const push = (value: string): void => {
    const line = value.split("\n")[0] ?? "";
    if (line === "" || (request !== "" && line.includes(request)) || parts.includes(line)) return;
    parts.push(line);
  };
  if (error instanceof Error) {
    push(error.message);
    if (error.cause instanceof Error) push(error.cause.message);
  }
  const detail = parts.join(" ");
  if (detail.startsWith("Fix:")) return detail;
  if (detail) return `Fix: Bedrock did not answer. ${detail}`;
  return "Fix: Bedrock did not answer.";
}

export type WakeEvent =
  | { id: string; kind: "chat"; team: string; text: string }
  | { id: string; kind: "schedule"; team: string; routine: string; text: string }
  | { id: string; kind: "github"; team: string; identifier: string; trigger: Trigger };

export interface AcceptResult {
  accepted: boolean;
  duplicate: boolean;
  ignored?: boolean;
  stalled?: boolean;
  error?: string;
  state?: string;
}

export interface ChiefRuntimeOptions {
  config: RuntimeConfig;
  memory: TeamMemory;
  bedrock: BedrockConverseClient;
  workRoot: string;
  engineerCardUrl: string;
  testerCardUrl: string;
  repository?: string;
  /** When set, the runtime uses this instead of spawning gate.command. */
  runGate?: (item: WorkItem) => Promise<{ ok: boolean; log: string; defer?: boolean }>;
  /** Send every model call through the adapter registry, including the fake provider. */
  throughRegistry?: boolean;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  schedule?: ScheduleFn;
}

function formatIdentifier(team: string, now: Date, sequence: number): string {
  const year = now.getUTCFullYear();
  const month = String(now.getUTCMonth() + 1).padStart(2, "0");
  const day = String(now.getUTCDate()).padStart(2, "0");
  return `${team}-${year}${month}${day}-${String(sequence).padStart(2, "0")}`;
}

function slug(why: string): string {
  const cleaned = why
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return cleaned || "work";
}

/**
 * One team's chief of staff. Chat, a due routine, or a GitHub delivery are
 * the only ways in. Nothing here polls.
 */
type AgentRole = "chief_of_staff" | "engineer" | "tester";

function failureCounts(item: WorkItem): FailureCounts {
  return {
    chief_of_staff: item.checkFailures?.chief_of_staff ?? 0,
    engineer: item.checkFailures?.engineer ?? 0,
    tester: item.checkFailures?.tester ?? 0,
  };
}

export class ChiefRuntime {
  readonly team: string;
  readonly wakes: Array<{ id: string; kind: WakeEvent["kind"] }> = [];
  readonly journal: string[] = [];
  private item: WorkItem | undefined;
  private sequence = 0;
  private lastFailure = "";
  private reportBaseUrl = "";
  private pendingReport: { identifier: string; resolve: (result: EngineerResult) => void; result?: EngineerResult } | undefined;
  private readonly seen = new Set<string>();
  private readonly drafts: DraftBox = { drafts: [] };
  private readonly scheduler: DueScheduler;
  private readonly bedrock: BedrockConverseClient;
  private readonly meter?: SpendMeter;
  private tail: Promise<void> = Promise.resolve();

  constructor(private readonly options: ChiefRuntimeOptions) {
    startRuntime(fileURLToPath(import.meta.url));
    this.team = options.config.team;
    this.scheduler = new DueScheduler(options.schedule ?? nodeSchedule);
    const inner: BedrockConverseClient = options.throughRegistry
      ? new RegistryClient(() =>
          createProviderRegistry(options.config, {
            configDir: options.config.configDir,
            bedrock: () => options.bedrock,
          }),
        )
      : options.config.bedrockMode === "aws"
        ? new RegistryClient(() =>
            createProviderRegistry(options.config, {
              configDir: options.config.configDir,
              bedrock: () =>
                createBedrockClient(
                  { mode: "aws", region: options.config.region, profile: options.config.bedrockProfile },
                  options.bedrock,
                ),
            }),
          )
        : options.bedrock;
    if (options.config.spendCapUsd === undefined) {
      this.bedrock = inner;
    } else {
      this.meter = new SpendMeter(inner, options.config.prices, options.config.spendCapUsd);
      this.bedrock = this.meter;
    }
  }

  setReportBaseUrl(url: string): void {
    this.reportBaseUrl = url.replace(/\/$/, "");
  }

  /** The engineer posts this when its A2A accept returned before the work finished. */
  completeEngineerReport(result: EngineerResult, identifier: string): void {
    if (this.pendingReport?.identifier === identifier) {
      this.pendingReport.result = result;
      this.pendingReport.resolve(result);
      return;
    }
    this.pendingReport = { identifier, resolve: () => undefined, result };
  }

  currentItem(): WorkItem | undefined {
    return this.item
      ? {
          ...this.item,
          checks: this.item.checks.map((check) => ({ ...check })),
          checkFailures: this.item.checkFailures ? { ...this.item.checkFailures } : undefined,
        }
      : undefined;
  }

  modelId(role: AgentRole): string {
    const failures = this.item ? (readAt<number>(failureCounts(this.item), role) ?? 0) : 0;
    return this.adapterFor(role, failures).currentModelId();
  }

  private adapterFor(role: AgentRole, failures: number): ModelAdapter {
    const settings = readAt<AgentSettings>(this.options.config.agents, role);
    if (!settings) throw new Error(`Unknown agent ${role}`);
    if (this.meter && this.item) this.meter.setWorkItem(this.item.identifier);
    return new ModelAdapter(
      this.bedrock,
      settings,
      this.options.config.region,
      failures,
      this.options.config.modelRetry,
    );
  }

  armScheduler(now = Date.now()): void {
    const routines = this.options.config.routines.map((routine) => {
      const dueAt = nextCron(routine.schedule, now);
      const following = nextCron(routine.schedule, dueAt);
      return {
        name: routine.name,
        team: this.team,
        dueAt,
        everyMs: following - dueAt,
      };
    });
    this.scheduler.arm(
      routines,
      (routine) => {
        const configured = this.options.config.routines.find((item) => item.name === routine.name);
        void this.accept({
          id: `schedule:${routine.team}:${routine.name}:${routine.dueAt}`,
          kind: "schedule",
          team: routine.team,
          routine: routine.name,
          text: configured?.says ?? `Routine ${routine.name} is due`,
        });
      },
      now,
    );
  }

  stop(): void {
    this.scheduler.stop();
  }

  spentUsd(): number {
    return this.meter?.spentUsd() ?? 0;
  }

  async flush(): Promise<void> {
    await this.tail;
  }

  /** Used when a work item file already exists, for example after a restart. */
  restore(item: WorkItem): void {
    if (item.team !== this.team) {
      throw new Error(`Refusing to restore a ${item.team} item into the ${this.team} runtime`);
    }
    this.item = item;
    this.write(item);
  }

  updateChecks(checks: AcceptanceCheck[]): void {
    if (!this.item) throw new Error("No work item");
    if (this.item.checksLocked) {
      throw new Error("Acceptance checks are locked after the spec is approved");
    }
    validateChecks(checks);
    this.item = { ...this.item, checks: checks.map((check) => ({ ...check })) };
    this.write(this.item);
  }

  accept(event: WakeEvent): Promise<AcceptResult> {
    const run = this.tail.then(() => this.handle(event));
    this.tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async handle(event: WakeEvent): Promise<AcceptResult> {
    if (this.seen.has(event.id)) {
      return { accepted: false, duplicate: true, state: this.item?.state };
    }
    if (event.team !== this.team) {
      return { accepted: false, duplicate: false, ignored: true, error: "wrong team" };
    }
    this.seen.add(event.id);
    this.wakes.push({ id: event.id, kind: event.kind });
    try {
      if (event.kind === "chat" || event.kind === "schedule") {
        return await this.draftFrom(event.kind === "chat" ? event.text : event.text);
      }
      return await this.applyGithub(event.identifier, event.trigger);
    } catch (error) {
      this.seen.delete(event.id);
      if (isBedrockCredentialsError(error)) throw error;
      if (isModelCallError(error) || isSpendCapError(error) || isUnmeteredCallError(error)) {
        return this.stall(diagnosis(error, eventText(event)));
      }
      throw error;
    }
  }

  private async draftFrom(text: string): Promise<AcceptResult> {
    if (this.item && this.item.state !== "Verified" && this.item.state !== "Cancelled") {
      return { accepted: true, duplicate: false, ignored: true, state: this.item.state };
    }
    const now = (this.options.now ?? (() => new Date()))();
    this.sequence += 1;
    let item: WorkItem = {
      identifier: formatIdentifier(this.team, now, this.sequence),
      team: this.team,
      name: slug(text),
      state: "Requested",
      retryCount: 0,
      stalled: false,
      why: text,
      checks: [],
      checksLocked: false,
      checkFailures: { chief_of_staff: 0, engineer: 0, tester: 0 },
    };
    this.item = item;
    const ladder = this.options.config.agents.chief_of_staff.modelLadder.length;
    let failures = failureCounts(item).chief_of_staff;
    for (let attempt = 0; attempt < Math.max(ladder, 1); attempt += 1) {
      const before = this.drafts.drafts.length;
      let reply = "";
      try {
        const agent = createChiefAgent({
          team: this.team,
          adapter: this.adapterFor("chief_of_staff", failures),
          memory: this.options.memory,
          drafts: this.drafts,
          request: text,
          sleep: this.options.sleep ?? ((ms) => new Promise((resolve) => {
            nodeSchedule(() => resolve(), ms);
          })),
        });
        reply = await runChiefTurn(agent, this.team, text);
      } catch (error) {
        if (isBedrockCredentialsError(error)) throw error;
        return this.stall(diagnosis(error, text));
      }
      const draft = this.drafts.drafts.length > before ? this.drafts.drafts.at(-1) : undefined;
      if (draft) {
        item = { ...item, why: draft.why, checks: draft.checks };
        this.item = item;
        this.write(item);
      }
      const claimed = draft !== undefined || claimsWrittenSpec(reply);
      const ready = specFileReady(this.options.workRoot, item.team, item.identifier);
      const outcome = specAttemptOutcome({
        claimedWritten: claimed,
        fileExists: ready,
        rung: this.adapterFor("chief_of_staff", failures).rung,
        ladderLength: ladder,
      });
      if (outcome === "written") {
        item = await this.after(item, "draft_spec");
        item = await this.after(item, "submit_spec");
        this.item = item;
        return { accepted: true, duplicate: false, state: item.state };
      }
      if (outcome === "retry") {
        failures += 1;
        continue;
      }
      if (outcome === "escalate") {
        return this.stall("Fix: the model claimed the spec was written, but the spec file is missing.");
      }
      return this.stall("Fix: the model replied without writing the spec file.");
    }
    return this.stall("Fix: the model claimed the spec was written, but the spec file is missing.");
  }

  private async applyGithub(identifier: string, trigger: Trigger): Promise<AcceptResult> {
    if (!this.item || this.item.identifier !== identifier) {
      return { accepted: true, duplicate: false, ignored: true, error: "no matching work item" };
    }
    try {
      this.item = await this.after(this.item, trigger);
    } catch (error) {
      if (error instanceof IllegalMoveError) {
        return { accepted: false, duplicate: false, error: error.message, state: this.item.state };
      }
      throw error;
    }
    return { accepted: true, duplicate: false, state: this.item.state, stalled: this.item.stalled };
  }

  private async after(item: WorkItem, trigger: Trigger): Promise<WorkItem> {
    const from = item.state;
    const moved = move(item, trigger, this.options.config.retryLimit);
    this.applyFailure(moved, trigger);
    this.record(from, moved);
    try {
      let next = moved;
      if (this.needsEngineer(moved, trigger)) {
        next = await this.engageEngineer(moved);
      } else if (moved.state === "Testing" && trigger === "gate_pass") {
        next = await this.engageTester(moved);
      } else if (trigger === "open_build_pr" && moved.state === "GateChecks") {
        next = await this.runLocalGate(moved);
      }
      this.item = next;
      return next;
    } catch (error) {
      const stalled = markStalled(this.item ?? moved);
      this.item = stalled;
      this.write(stalled);
      throw error;
    }
  }

  private needsEngineer(item: WorkItem, trigger: Trigger): boolean {
    return (
      item.state === "Building" &&
      (trigger === "owner_yes_spec" ||
        trigger === "gate_fail" ||
        trigger === "tester_fail" ||
        trigger === "owner_no_deploy" ||
        trigger === "send_back")
    );
  }

  private applyFailure(item: WorkItem, trigger: Trigger): void {
    const counts = failureCounts(item);
    if (trigger === "gate_fail" || trigger === "tester_fail") counts.engineer += 1;
    if (trigger === "tester_fail") counts.tester += 1;
    item.checkFailures = counts;
  }

  private async runLocalGate(item: WorkItem): Promise<WorkItem> {
    const result = this.options.runGate
      ? await this.options.runGate(item)
      : await runCommand(this.options.config.gateCommand, { cwd: this.options.workRoot }).then((ran) => ({
          ok: ran.code === 0,
          log: ran.out,
          defer: false,
        }));
    if (result.defer) return item;
    this.lastFailure = result.ok ? "" : result.log.slice(-4000);
    return this.after(item, result.ok ? "gate_pass" : "gate_fail");
  }

  private expectReport(identifier: string): Promise<EngineerResult> {
    if (this.pendingReport?.identifier === identifier && this.pendingReport.result) {
      return Promise.resolve(this.pendingReport.result);
    }
    return new Promise((resolve) => {
      this.pendingReport = { identifier, resolve, result: undefined };
    });
  }

  private async engageEngineer(item: WorkItem): Promise<WorkItem> {
    const task: EngineerTask = {
      taskFile: specRelativePath(item),
      repository: this.options.repository ?? this.options.config.repositoryName,
      team: item.team,
      identifier: item.identifier,
      model: this.modelId("engineer"),
      lastFailure: this.lastFailure,
      repositoryUrl: this.options.config.repositoryUrl,
      testsRequired:
        "When you change a file under apps/<team>/api/src or apps/<team>/web/src, add or change a test for that team. A source change with no test fails the gate.",
    };
    this.pendingReport = undefined;
    if (this.reportBaseUrl !== "") task.reportUrl = `${this.reportBaseUrl}/events/agent`;
    const text = await handOff({ name: "engineer", cardUrl: this.options.engineerCardUrl, task });
    let result = parseResult<EngineerResult & { accepted?: boolean }>(text);
    if (!result.branch) {
      if (result.accepted !== true) throw new Error(`Engineer contract was not met: ${text}`);
      result = await this.expectReport(item.identifier);
    }
    if (result.usage && this.meter) {
      this.meter.setWorkItem(item.identifier);
      const provider = this.adapterFor("engineer", readAt<number>(failureCounts(item), "engineer") ?? 0).currentProvider();
      this.meter.add(task.model, result.usage.inputTokens, result.usage.outputTokens, provider);
    }
    const expectedBranch = `work/${item.team}/${item.identifier}`;
    if (result.branch !== expectedBranch || !result.pullRequest || !result.commit) {
      throw new Error(`Engineer contract was not met: ${text}`);
    }
    const withResult: WorkItem = {
      ...item,
      branch: result.branch,
      pullRequest: result.pullRequest,
      commit: result.commit,
    };
    return this.after(withResult, "open_build_pr");
  }

  private async engageTester(item: WorkItem): Promise<WorkItem> {
    if (!item.commit) throw new Error("Tester requires the engineer commit");
    const task = {
      commit: item.commit,
      repository: this.options.repository ?? this.options.config.repositoryName,
      checks: item.checks,
    };
    const text = await handOff({ name: "tester", cardUrl: this.options.testerCardUrl, task });
    const result = parseResult<TesterResult>(text);
    if (result.commit !== item.commit || (result.verdict !== "pass" && result.verdict !== "fail")) {
      throw new Error(`Tester contract was not met: ${text}`);
    }
    if (!result.evidence || result.evidence.length === 0) {
      throw new Error("Tester verdict has no evidence");
    }
    await reportTesterVerdict({
      repository: this.options.repository ?? "gwasan/trio",
      commit: result.commit,
      verdict: result.verdict,
      evidence: result.evidence[0] ?? "",
    });
    const trigger: Trigger = result.verdict === "pass" ? "tester_pass" : "tester_fail";
    const withVerdict: WorkItem = { ...item, verdict: result.verdict, evidence: result.evidence };
    return this.after(withVerdict, trigger);
  }

  private record(from: WorkItem["state"], next: WorkItem): void {
    const line = moveMessage(next.identifier, from, next.state);
    this.journal.push(line);
    this.item = next;
    this.write(next);
    const logPath = path.join(this.options.workRoot, "specs", this.team, "moves.log");
    mkdirSync(path.dirname(logPath), { recursive: true });
    appendFileSync(logPath, line + "\n", "utf8");
  }

  private stall(error?: string): AcceptResult {
    if (this.item) {
      this.item = markStalled(this.item);
      if (specFileReady(this.options.workRoot, this.item.team, this.item.identifier)) this.write(this.item);
      else this.erase(this.item);
    }
    return {
      accepted: error === undefined,
      duplicate: false,
      stalled: true,
      state: this.item?.state,
      ...(error === undefined ? {} : { error }),
    };
  }

  private erase(item: WorkItem): void {
    rmSync(path.join(this.options.workRoot, "specs", item.team, `${item.identifier}.md`), { force: true });
  }

  private write(item: WorkItem): void {
    if (item.checks.length === 0) this.erase(item);
    else writeWorkItem(this.options.workRoot, item);
    this.options.memory.saveMachine(item.team, item.identifier, machineRecord(item));
  }
}
