import { createHash, randomUUID } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

import {
  AGENT_CARD_PATH,
  type AgentCard,
  type Task,
} from "@a2a-js/sdk";
import {
  DefaultRequestHandler,
  InMemoryTaskStore,
  type AgentExecutor,
  type ExecutionEventBus,
  type RequestContext,
} from "@a2a-js/sdk/server";
import { agentCardHandler, jsonRpcHandler, UserBuilder } from "@a2a-js/sdk/server/express";
import express from "express";

export interface AcceptanceCheck {
  number: number;
  says: string;
  test: string;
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function userText(message: RequestContext["userMessage"]): string {
  return message.parts
    .filter((part): part is { kind: "text"; text: string } => part.kind === "text")
    .map((part) => part.text)
    .join("\n");
}

export function buildAgentCard(name: string, description: string, url: string, skill: string): AgentCard {
  return {
    name,
    description,
    protocolVersion: "0.3.0",
    version: "0.0.0",
    url,
    preferredTransport: "JSONRPC",
    additionalInterfaces: [{ transport: "JSONRPC", url }],
    capabilities: { streaming: false, pushNotifications: false },
    defaultInputModes: ["text"],
    defaultOutputModes: ["text"],
    skills: [{ id: skill, name, description, tags: [skill] }],
  };
}

async function listen(app: express.Express): Promise<{ server: Server; url: string }> {
  const server = await new Promise<Server>((resolve, reject) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
    listening.on("error", reject);
  });
  const address = server.address() as AddressInfo;
  return { server, url: `http://127.0.0.1:${address.port}` };
}

export async function startContractServer(options: {
  name: string;
  description: string;
  skill: string;
  requests: unknown[];
  handle: (input: unknown) => unknown | Promise<unknown>;
}): Promise<ContractServer> {
  const app = express();
  const { server, url } = await listen(app);
  const agentCard = buildAgentCard(options.name, options.description, `${url}/`, options.skill);
  const executor: AgentExecutor = {
    async execute(context: RequestContext, bus: ExecutionEventBus): Promise<void> {
      const raw = userText(context.userMessage);
      let payload: unknown;
      let failed = false;
      let body = "";
      try {
        payload = JSON.parse(raw) as unknown;
        options.requests.push(payload);
        body = JSON.stringify(await options.handle(payload));
      } catch (error) {
        failed = true;
        body = JSON.stringify({ error: error instanceof Error ? error.message : String(error) });
      }
      const task: Task = {
        id: context.taskId,
        contextId: context.contextId,
        kind: "task",
        history: [context.userMessage],
        status: {
          state: failed ? "failed" : "completed",
          timestamp: new Date().toISOString(),
        },
        artifacts: [
          {
            artifactId: randomUUID(),
            name: "result",
            parts: [{ kind: "text", text: body }],
          },
        ],
      };
      bus.publish(task);
      bus.finished();
    },
    async cancelTask(taskId: string, bus: ExecutionEventBus): Promise<void> {
      bus.publish({
        id: taskId,
        contextId: taskId,
        kind: "task",
        status: { state: "canceled", timestamp: new Date().toISOString() },
      });
      bus.finished();
    },
  };
  const handler = new DefaultRequestHandler(agentCard, new InMemoryTaskStore(), executor);
  app.use(`/${AGENT_CARD_PATH}`, agentCardHandler({ agentCardProvider: handler }));
  app.use(jsonRpcHandler({ requestHandler: handler, userBuilder: UserBuilder.noAuthentication }));
  return {
    url,
    requests: options.requests,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

function assertTeamPath(taskFile: string, team: string): void {
  if (taskFile.startsWith("/")) {
    throw new Error("Engineer path is absolute");
  }
  if (taskFile.includes("\\")) {
    throw new Error("Engineer path contains a backslash");
  }
  const parts = taskFile.split("/");
  if (parts.some((part) => part === "")) {
    throw new Error("Engineer path contains an empty segment");
  }
  if (parts.some((part) => part === ".")) {
    throw new Error("Engineer path contains a dot segment");
  }
  if (parts.some((part) => part === "..")) {
    throw new Error("Engineer path contains a parent segment");
  }
  const allowed = [`specs/${team}/`, `apps/${team}/api/`, `apps/${team}/web/`, `config/teams/${team}/`];
  if (!allowed.some((prefix) => taskFile.startsWith(prefix))) {
    throw new Error("Engineer path is outside the team folders");
  }
}

export function pullRequestUrl(repository: string, branch: string, sequence: number, repositoryUrl?: string): string {
  if (repositoryUrl) return `${repositoryUrl.replace(/\/$/, "")}#${branch}`;
  return `https://github.com/${repository}/pull/${sequence}`;
}

export interface ReportingServer extends ContractServer {
  settled: Promise<void>;
}

/**
 * Accepts the task and returns straight away. The handler then reports
 * the result, so a long engineer turn does not hold the HTTP request.
 */
export async function startAgent(options: {
  name: string;
  description: string;
  skill: string;
  handle: (input: unknown) => Promise<unknown>;
  report?: (result: unknown) => void | Promise<void>;
}): Promise<ReportingServer> {
  let resolveSettled: () => void = () => undefined;
  const settled = new Promise<void>((resolve) => {
    resolveSettled = resolve;
  });
  const requests: unknown[] = [];
  const server = await startContractServer({
    name: options.name,
    description: options.description,
    skill: options.skill,
    requests,
    handle: (input) => {
      const pending = Promise.resolve()
        .then(() => options.handle(input))
        .then(async (result) => {
          if (options.report) await options.report(result);
          return result;
        })
        .finally(resolveSettled);
      void pending;
      return { accepted: true };
    },
  });
  return { ...server, requests, settled };
}

export function engineerResult(
  input: unknown,
  sequence: { n: number },
  scope?: { team: string; repository: string },
  link?: { repositoryUrl?: string },
): EngineerResult {
  if (!isRecord(input)) throw new Error("Engineer task must be a JSON object");
  const taskFile = input.taskFile;
  const repository = input.repository;
  const team = input.team;
  const identifier = input.identifier;
  if (
    typeof taskFile !== "string" ||
    typeof repository !== "string" ||
    typeof team !== "string" ||
    typeof identifier !== "string"
  ) {
    throw new Error("Engineer task requires taskFile, repository, team, and identifier");
  }
  if (link?.repositoryUrl) {
    if (repository.trim() === "") throw new Error("Engineer repository is empty");
  } else if (repository !== "gwasan/trio") {
    throw new Error("Engineer repository must be gwasan/trio");
  }
  if (scope && repository !== scope.repository) {
    throw new Error("Engineer repository does not match its scope");
  }
  if (scope && team !== scope.team) {
    throw new Error("Engineer team does not match its scope");
  }
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(team)) {
    throw new Error("Engineer team is outside its scope");
  }
  if (!/^[a-z0-9-]+$/.test(identifier)) {
    throw new Error("Engineer identifier is outside its scope");
  }
  if (identifier === "main") {
    throw new Error("Engineer identifier is reserved");
  }
  assertTeamPath(taskFile, team);
  sequence.n += 1;
  const branch = `work/${team}/${identifier}`;
  const commit = createHash("sha256").update(`${branch}:${sequence.n}`).digest("hex").slice(0, 12);
  return {
    branch,
    pullRequest: pullRequestUrl(repository, branch, sequence.n, link?.repositoryUrl),
    commit,
  };
}

export function testerResult(
  input: unknown,
  verdict: "pass" | "fail",
  writeEvidence: (commit: string, verdict: "pass" | "fail") => string,
  options?: { repository?: string },
): TesterResult {
  if (!isRecord(input)) throw new Error("Tester task must be a JSON object");
  const commit = input.commit;
  const repository = input.repository;
  const checks = input.checks;
  if (typeof commit !== "string" || !/^[0-9a-f]{7,64}$/.test(commit)) {
    throw new Error("Tester requires a real non-empty commit");
  }
  const expectedRepository = options?.repository ?? "gwasan/trio";
  if (typeof repository !== "string" || repository !== expectedRepository) {
    throw new Error(`Tester repository must be ${expectedRepository}`);
  }
  if (!Array.isArray(checks) || checks.length === 0) {
    throw new Error("Tester task requires checks");
  }
  const results: TesterCheckResult[] = checks.map((check, index) => {
    if (!isRecord(check) || typeof check.number !== "number") {
      throw new Error("Tester check is missing a number");
    }
    const result = verdict === "fail" && index === 0 ? "fail" : "pass";
    return { number: check.number, result };
  });
  return {
    commit,
    verdict,
    checks: results,
    evidence: [writeEvidence(commit, verdict)],
  };
}
