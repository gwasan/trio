import { parse } from "yaml";

import { path, readAt, readFileSync, writeAt } from "./scheduler.js";
import { assertRetryLimit } from "./state-machine.js";

export interface ModelRef {
  provider: "bedrock";
  name: string;
}

export interface AgentSettings {
  framework: string;
  modelLadder: ModelRef[];
  stepUpAfterFailures: number;
}

export type AgentRole = "chief_of_staff" | "engineer" | "tester";

export interface RoutineSettings {
  name: string;
  everyMinutes: number;
}

export interface RuntimeConfig {
  version: number;
  environment: string;
  region: string;
  bedrockMode: "fake" | "aws";
  bedrockProfile?: string;
  agents: Record<AgentRole, AgentSettings>;
  retryLimit: number;
  webhookSecretEnv: string;
  routines: RoutineSettings[];
  team: string;
}

const AWS_REGION = /^[a-z]{2}(-[a-z0-9]+)+$/;

function configuredRegion(value: unknown): string {
  if (typeof value !== "string" || !AWS_REGION.test(value)) {
    throw new Error("region must look like ap-southeast-2. The default is Sydney.");
  }
  return value;
}

const BASE_KEYS = new Set([
  "version",
  "environment",
  "bedrock",
  "agents",
  "memory",
  "state_machine",
  "github",
]);

const OVERLAY_KEYS = new Set(["team", "agents", "extra_checks", "tools", "routines"]);
const OVERLAY_AGENT_KEYS = new Set(["model_ladder", "step_up_after_failures", "tools"]);

const SECRET_KEY = /(password|secret|token|api_key|credential)/i;
const RAW_SECRET = /^(sk-|AKIA|ASIA|xox[baprs]-|ghp_|github_pat_|-----BEGIN )/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function assertNoSecretValue(key: string, value: string): void {
  if (value.startsWith("env:") || value.startsWith("secret://")) return;
  if (RAW_SECRET.test(value) || (SECRET_KEY.test(key) && value !== "")) {
    throw new Error(`Refusing a raw secret in configuration at ${key}`);
  }
}

function gatewayHosts(): string[] {
  return [
    ["open", "router.ai"],
    ["port", "key.ai"],
    ["lite", "llm"],
    ["api.openai", ".com"],
    ["groq", ".com"],
    ["together", ".xyz"],
    ["together", ".ai"],
    ["fireworks", ".ai"],
    ["helicone", ".ai"],
  ].map((parts) => parts.join(""));
}

export function assertNoGateway(value: string): void {
  const lower = value.toLowerCase();
  if (lower.includes("gateway") || gatewayHosts().some((host) => lower.includes(host))) {
    throw new Error("Refusing a model gateway or router host in configuration");
  }
}

function walkSecrets(value: unknown, key: string): void {
  if (typeof value === "string") {
    assertNoSecretValue(key, value);
    assertNoGateway(value);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((entry, index) => walkSecrets(entry, `${key}[${index}]`));
    return;
  }
  if (isRecord(value)) {
    for (const [child, nested] of Object.entries(value)) {
      walkSecrets(nested, key ? `${key}.${child}` : child);
    }
  }
}

function unknownKeys(value: Record<string, unknown>, allowed: Set<string>): string[] {
  return Object.keys(value).filter((key) => !allowed.has(key));
}

function readYaml(file: string): Record<string, unknown> {
  const parsed: unknown = parse(readFileSync(file, "utf8"));
  if (!isRecord(parsed)) {
    throw new Error(`${file} must be a YAML mapping`);
  }
  walkSecrets(parsed, "");
  return parsed;
}

function modelRef(value: unknown): ModelRef {
  if (!isRecord(value) || value.provider !== "bedrock" || typeof value.name !== "string" || !value.name) {
    throw new Error("Every model rung must be { provider: bedrock, name }");
  }
  return { provider: "bedrock", name: value.name };
}

function agentSettings(value: unknown, fallback?: AgentSettings): AgentSettings {
  if (!isRecord(value)) throw new Error("Agent settings must be a mapping");
  const ladderSource = value.model_ladder ?? fallback?.modelLadder;
  if (!Array.isArray(ladderSource) || ladderSource.length === 0) {
    throw new Error("An agent needs a model ladder with at least one rung");
  }
  const step = value.step_up_after_failures ?? fallback?.stepUpAfterFailures;
  if (typeof step !== "number" || !Number.isInteger(step) || step < 1 || step > 10) {
    throw new Error("step_up_after_failures must be an integer from 1 to 10");
  }
  const framework = value.framework ?? fallback?.framework;
  if (typeof framework !== "string" || !framework) {
    throw new Error("Agent framework is missing");
  }
  return {
    framework,
    modelLadder: ladderSource.map(modelRef),
    stepUpAfterFailures: step,
  };
}

function routinesFrom(value: unknown): RoutineSettings[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error("routines must be a list");
  return value.map((entry) => {
    if (!isRecord(entry) || typeof entry.name !== "string" || !entry.name) {
      throw new Error("Each routine needs a name");
    }
    if (typeof entry.every_minutes !== "number" || !Number.isInteger(entry.every_minutes) || entry.every_minutes < 1) {
      throw new Error(`Routine ${entry.name} needs every_minutes >= 1`);
    }
    if (!Number.isFinite(entry.every_minutes * 60_000)) {
      throw new Error(`Routine ${entry.name} interval overflows the timer`);
    }
    return { name: entry.name, everyMinutes: entry.every_minutes };
  });
}

export function loadConfig(configDir: string, team: string): RuntimeConfig {
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(team)) {
    throw new Error(`Team name is not allowed: ${team}`);
  }
  const base = readYaml(path.join(configDir, "base.yaml"));
  const extra = unknownKeys(base, BASE_KEYS);
  if (extra.length > 0) {
    throw new Error(`Unknown configuration keys: ${extra.join(", ")}`);
  }
  if (!isRecord(base.bedrock)) throw new Error("bedrock settings are missing");
  const region = configuredRegion(base.bedrock.region);
  if (base.bedrock.mode !== "fake" && base.bedrock.mode !== "aws") {
    throw new Error("bedrock.mode must be fake or aws");
  }
  if (!isRecord(base.agents)) throw new Error("agents are missing");
  const agents: Record<AgentRole, AgentSettings> = {
    chief_of_staff: agentSettings(base.agents.chief_of_staff),
    engineer: agentSettings(base.agents.engineer),
    tester: agentSettings(base.agents.tester),
  };
  if (!isRecord(base.memory) || base.memory.backend !== "sqlite") {
    throw new Error(
      "This spike stores memory in SQLite. Mem0 open source needs an LLM and an embedder; the defaults call OpenAI, and a local setup needs Ollama or LM Studio, which this environment does not have.",
    );
  }
  if (!isRecord(base.state_machine)) throw new Error("state_machine is missing");
  const retryLimit = base.state_machine.retry_limit;
  if (typeof retryLimit !== "number") throw new Error("state_machine.retry_limit is missing");
  assertRetryLimit(retryLimit);
  if (!isRecord(base.github) || typeof base.github.webhook_secret !== "string") {
    throw new Error("github.webhook_secret must be an env: reference");
  }
  if (!base.github.webhook_secret.startsWith("env:")) {
    throw new Error("github.webhook_secret must be an env: reference");
  }

  const teamFile = path.join(configDir, "teams", team, "team.yaml");
  const overlay = readYaml(teamFile);
  const overlayExtra = unknownKeys(overlay, OVERLAY_KEYS);
  if (overlayExtra.length > 0) {
    throw new Error(
      `Team overlay cannot change ${overlayExtra.join(", ")}. It may set model ladder, extra checks, tools, and routines.`,
    );
  }
  if (overlay.team !== undefined && overlay.team !== team) {
    throw new Error(`Team overlay says ${String(overlay.team)} but the folder is ${team}`);
  }
  if (overlay.agents !== undefined) {
    if (!isRecord(overlay.agents)) throw new Error("Overlay agents must be a mapping");
    for (const [role, settings] of Object.entries(overlay.agents)) {
      if (role !== "chief_of_staff" && role !== "engineer" && role !== "tester") {
        throw new Error(`Unknown agent in overlay: ${role}`);
      }
      if (!isRecord(settings)) throw new Error(`Overlay for ${role} must be a mapping`);
      const bad = unknownKeys(settings, OVERLAY_AGENT_KEYS);
      if (bad.length > 0) {
        throw new Error(`Team overlay cannot set ${role}.${bad.join(", ")}`);
      }
      const current = readAt<AgentSettings>(agents, role);
      if (!current) throw new Error(`Unknown agent in overlay: ${role}`);
      writeAt(
        agents,
        role,
        agentSettings(
          {
            framework: current.framework,
            model_ladder: settings.model_ladder ?? current.modelLadder,
            step_up_after_failures: settings.step_up_after_failures ?? current.stepUpAfterFailures,
          },
          current,
        ),
      );
    }
  }
  if (overlay.extra_checks !== undefined && !Array.isArray(overlay.extra_checks)) {
    throw new Error("extra_checks must be a list of checks to add");
  }

  let routines = routinesFrom(overlay.routines);
  const routinesFile = path.join(configDir, "teams", team, "routines.yaml");
  try {
    const routineDoc = readYaml(routinesFile);
    const routineExtra = unknownKeys(routineDoc, new Set(["routines"]));
    if (routineExtra.length > 0) {
      throw new Error(`routines.yaml cannot set ${routineExtra.join(", ")}`);
    }
    routines = [...routines, ...routinesFrom(routineDoc.routines)];
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") throw error;
  }

  return {
    version: 1,
    environment: String(base.environment),
    region,
    bedrockMode: base.bedrock.mode,
    bedrockProfile: typeof base.bedrock.profile === "string" ? base.bedrock.profile : undefined,
    agents,
    retryLimit,
    webhookSecretEnv: base.github.webhook_secret.slice("env:".length),
    routines,
    team,
  };
}
