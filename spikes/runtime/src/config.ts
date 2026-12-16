import { parse } from "yaml";

import { envValue, path, readAt, readFileSync, writeAt } from "./scheduler.js";
import { assertRetryLimit } from "./state-machine.js";

export interface ModelRef {
  /** Registry key: `bedrock`, `openai-compatible`, a `providers` name, or a module path. */
  provider: string;
  name: string;
  maxTokens?: number;
  inputPerMillion?: number;
  outputPerMillion?: number;
}

/** One entry under `providers:`. The ladder's `provider` names this key. */
export interface ProviderConfig {
  /** `bedrock`, `openai-compatible`, or a module path that exports `createProvider`. */
  adapter: string;
  baseUrl?: string;
  /** An `env:NAME` reference. Never a raw key. */
  apiKey?: string;
  /** Header name to a literal or an `env:NAME` reference. */
  headers: Record<string, string>;
  /** Path after `base_url`. The OpenAI-compatible default is `/chat/completions`. */
  path?: string;
}

export interface AgentSettings {
  framework: string;
  modelLadder: ModelRef[];
  stepUpAfterFailures: number;
  maxTokens?: number;
}

export interface ModelPrice {
  inputPerMillion: number;
  outputPerMillion: number;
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
  prices: Readonly<Record<string, ModelPrice>>;
  spendCapUsd?: number;
  agents: Record<AgentRole, AgentSettings>;
  retryLimit: number;
  webhookSecretEnv: string;
  routines: RoutineSettings[];
  team: string;
  gateCommand: string;
  repositoryName: string;
  repositoryUrl?: string;
  providers: Readonly<Record<string, ProviderConfig>>;
  configDir: string;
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
  "gate",
  "repository",
  "providers",
]);

const OVERLAY_KEYS = new Set(["team", "agents", "extra_checks", "tools", "routines"]);
const OVERLAY_AGENT_KEYS = new Set(["model_ladder", "step_up_after_failures", "tools"]);
const BEDROCK_KEYS = new Set(["region", "mode", "profile", "prices", "spend_cap_usd"]);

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

function walkSecrets(value: unknown, key: string): void {
  if (typeof value === "string") {
    assertNoSecretValue(key, value);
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

function optionalPositive(value: unknown, label: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new Error(`${label} must be a positive integer`);
  }
  return value;
}

function optionalPrice(value: unknown, label: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error(`${label} must be a non-negative number`);
  }
  return value;
}

function modelRef(value: unknown): ModelRef {
  if (!isRecord(value)) throw new Error("Every model rung must be { provider, name }");
  const extra = unknownKeys(
    value,
    new Set(["provider", "name", "max_tokens", "input_per_million", "output_per_million"]),
  );
  if (extra.length > 0) throw new Error(`Unknown model rung keys: ${extra.join(", ")}`);
  if (typeof value.provider !== "string" || value.provider.trim() === "") {
    throw new Error("Every model rung must be { provider, name }");
  }
  if (typeof value.name !== "string" || value.name.trim() === "") {
    throw new Error("Every model rung must be { provider, name }");
  }
  const inputPerMillion = optionalPrice(value.input_per_million, `${value.name} input_per_million`);
  const outputPerMillion = optionalPrice(value.output_per_million, `${value.name} output_per_million`);
  if ((inputPerMillion === undefined) !== (outputPerMillion === undefined)) {
    throw new Error(`Model ${value.name} needs both input_per_million and output_per_million`);
  }
  return {
    provider: value.provider,
    name: value.name,
    maxTokens: optionalPositive(value.max_tokens, `${value.name} max_tokens`),
    inputPerMillion,
    outputPerMillion,
  };
}

function isModulePath(value: string): boolean {
  return (
    value.startsWith(".") ||
    value.startsWith("/") ||
    value.endsWith(".mjs") ||
    value.endsWith(".js") ||
    value.endsWith(".cjs") ||
    value.endsWith(".ts")
  );
}

/**
 * Resolves a ladder `provider` to an adapter definition.
 * Built-ins are `bedrock` and `openai-compatible`. A module path is an adapter too.
 * Named entries live under `providers:`.
 */
export function providerDefinition(
  providers: Readonly<Record<string, ProviderConfig>>,
  provider: string,
): ProviderConfig {
  const named = readAt<ProviderConfig>(providers, provider);
  if (named) return named;
  if (provider === "bedrock") return { adapter: "bedrock", headers: {} };
  if (isModulePath(provider)) return { adapter: provider, headers: {} };
  if (provider === "openai-compatible") {
    throw new Error("openai-compatible needs a providers.openai-compatible entry with base_url");
  }
  throw new Error(
    `Unknown provider ${provider}. Built-ins are bedrock and openai-compatible. Add a providers entry or a module path.`,
  );
}

function stringMap(value: unknown, label: string): Record<string, string> {
  if (value === undefined) return {};
  if (!isRecord(value)) throw new Error(`${label} must be a mapping`);
  const headers: Record<string, string> = {};
  for (const [name, header] of Object.entries(value)) {
    if (name.trim() === "" || typeof header !== "string") {
      throw new Error(`${label}.${name} must be a string`);
    }
    writeAt(headers, name, header);
  }
  return headers;
}

function providersFrom(value: unknown): Record<string, ProviderConfig> {
  if (value === undefined) return {};
  if (!isRecord(value)) throw new Error("providers must be a mapping");
  const providers: Record<string, ProviderConfig> = {};
  for (const [id, entry] of Object.entries(value)) {
    if (!isRecord(entry)) throw new Error(`providers.${id} must be a mapping`);
    const adapter = entry.adapter;
    if (typeof adapter !== "string" || adapter.trim() === "") {
      throw new Error(`providers.${id}.adapter is missing`);
    }
    const allowed =
      adapter === "bedrock"
        ? new Set(["adapter"])
        : new Set(["adapter", "base_url", "api_key", "headers", "path"]);
    const extra = unknownKeys(entry, allowed);
    if (extra.length > 0) throw new Error(`Unknown providers.${id} keys: ${extra.join(", ")}`);
    if (adapter !== "bedrock" && adapter !== "openai-compatible" && !isModulePath(adapter)) {
      throw new Error(`providers.${id}.adapter must be bedrock, openai-compatible, or a module path`);
    }
    let baseUrl: string | undefined;
    if (entry.base_url !== undefined) {
      if (typeof entry.base_url !== "string" || !/^https?:\/\//.test(entry.base_url)) {
        throw new Error(`providers.${id}.base_url must be an http or https URL`);
      }
      baseUrl = entry.base_url;
    }
    if (adapter === "openai-compatible" && !baseUrl) {
      throw new Error(`providers.${id} uses openai-compatible and needs base_url`);
    }
    let apiKey: string | undefined;
    if (entry.api_key !== undefined) {
      if (typeof entry.api_key !== "string" || !entry.api_key.startsWith("env:")) {
        throw new Error(`providers.${id}.api_key must be an env: reference`);
      }
      apiKey = entry.api_key;
    }
    let requestPath: string | undefined;
    if (entry.path !== undefined) {
      if (typeof entry.path !== "string" || !entry.path.startsWith("/")) {
        throw new Error(`providers.${id}.path must start with /`);
      }
      requestPath = entry.path;
    }
    writeAt(providers, id, {
      adapter,
      baseUrl,
      apiKey,
      headers: stringMap(entry.headers, `providers.${id}.headers`),
      path: requestPath,
    });
  }
  return providers;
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
  const maxTokens = value.max_tokens ?? fallback?.maxTokens;
  if (maxTokens !== undefined && (typeof maxTokens !== "number" || !Number.isInteger(maxTokens) || maxTokens < 1)) {
    throw new Error("max_tokens must be a positive integer");
  }
  return {
    framework,
    modelLadder: ladderSource.map(modelRef),
    stepUpAfterFailures: step,
    maxTokens: typeof maxTokens === "number" ? maxTokens : undefined,
  };
}

function pricesFrom(value: unknown): Record<string, ModelPrice> {
  if (value === undefined) return {};
  if (!isRecord(value)) throw new Error("bedrock.prices must be a mapping of model id to prices");
  const prices: Record<string, ModelPrice> = {};
  for (const [model, price] of Object.entries(value)) {
    if (!isRecord(price) || typeof price.input_per_million !== "number" || typeof price.output_per_million !== "number") {
      throw new Error(`bedrock.prices.${model} needs input_per_million and output_per_million`);
    }
    if (price.input_per_million < 0 || price.output_per_million < 0) {
      throw new Error(`bedrock.prices.${model} cannot be negative`);
    }
    writeAt(prices, model, { inputPerMillion: price.input_per_million, outputPerMillion: price.output_per_million });
  }
  return prices;
}

function bedrockMode(value: unknown): "fake" | "aws" {
  const override = envValue("TRIO_BEDROCK_MODE");
  const mode = override ?? value;
  if (mode !== "fake" && mode !== "aws") {
    throw new Error(override ? "TRIO_BEDROCK_MODE must be fake or aws" : "bedrock.mode must be fake or aws");
  }
  return mode;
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
  const bedrockExtra = unknownKeys(base.bedrock, BEDROCK_KEYS);
  if (bedrockExtra.length > 0) {
    throw new Error(`Unknown bedrock keys: ${bedrockExtra.join(", ")}`);
  }
  const region = configuredRegion(base.bedrock.region);
  const mode = bedrockMode(base.bedrock.mode);
  const providers = providersFrom(base.providers);
  const spendCap = base.bedrock.spend_cap_usd;
  if (spendCap !== undefined && (typeof spendCap !== "number" || !Number.isFinite(spendCap) || spendCap < 0)) {
    throw new Error("bedrock.spend_cap_usd must be a non-negative number");
  }
  let gateCommand = "trio check";
  if (base.gate !== undefined) {
    if (!isRecord(base.gate) || typeof base.gate.command !== "string" || base.gate.command.trim() === "") {
      throw new Error("gate.command must be a command string");
    }
    const gateExtra = unknownKeys(base.gate, new Set(["command"]));
    if (gateExtra.length > 0) throw new Error(`Unknown gate keys: ${gateExtra.join(", ")}`);
    gateCommand = base.gate.command;
  }
  let repositoryName = "gwasan/trio";
  let repositoryUrl: string | undefined;
  if (base.repository !== undefined) {
    if (!isRecord(base.repository) || typeof base.repository.name !== "string" || base.repository.name.trim() === "") {
      throw new Error("repository.name is missing");
    }
    const repositoryExtra = unknownKeys(base.repository, new Set(["name", "url"]));
    if (repositoryExtra.length > 0) throw new Error(`Unknown repository keys: ${repositoryExtra.join(", ")}`);
    repositoryName = base.repository.name;
    if (base.repository.url !== undefined) {
      if (typeof base.repository.url !== "string" || base.repository.url.trim() === "") {
        throw new Error("repository.url must be a URL");
      }
      repositoryUrl = base.repository.url;
    }
  }
  if (!isRecord(base.agents)) throw new Error("agents are missing");
  const agents: Record<AgentRole, AgentSettings> = {
    chief_of_staff: agentSettings(base.agents.chief_of_staff),
    engineer: agentSettings(base.agents.engineer),
    tester: agentSettings(base.agents.tester),
  };
  if (!isRecord(base.memory) || base.memory.backend !== "sqlite") {
    throw new Error("Fix: memory.backend must be sqlite.");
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
            model_ladder:
              settings.model_ladder ??
              current.modelLadder.map((rung) => ({
                provider: rung.provider,
                name: rung.name,
                max_tokens: rung.maxTokens,
                input_per_million: rung.inputPerMillion,
                output_per_million: rung.outputPerMillion,
              })),
            step_up_after_failures: settings.step_up_after_failures ?? current.stepUpAfterFailures,
            max_tokens: current.maxTokens,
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

  const prices = pricesFrom(base.bedrock.prices);
  for (const agent of Object.values(agents)) {
    for (const rung of agent.modelLadder) {
      providerDefinition(providers, rung.provider);
      if (rung.inputPerMillion !== undefined && rung.outputPerMillion !== undefined) {
        writeAt(prices, rung.name, { inputPerMillion: rung.inputPerMillion, outputPerMillion: rung.outputPerMillion });
      }
    }
  }

  return {
    version: 1,
    environment: String(base.environment),
    region,
    bedrockMode: mode,
    bedrockProfile: typeof base.bedrock.profile === "string" ? base.bedrock.profile : undefined,
    prices,
    spendCapUsd: typeof spendCap === "number" ? spendCap : undefined,
    agents,
    retryLimit,
    webhookSecretEnv: base.github.webhook_secret.slice("env:".length),
    routines,
    team,
    gateCommand,
    repositoryName,
    repositoryUrl,
    providers,
    configDir,
  };
}
