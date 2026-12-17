import { BUILT_IN_ADAPTERS, isModulePath, routineSettingsError } from "@trio/runtime";
import { envValue, path, readAt, readFileSync, writeAt } from "./scheduler.js";
import {
  asConfigMap,
  ConfigBoundaryError,
  mapChild,
  parseConfigText,
  unknownKeyErrors,
  type ConfigMap,
} from "./config-error.js";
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
  /** Header name to a literal routing value, or an `env:NAME` reference when the header carries a credential. */
  headers: Record<string, string>;
  /** Path after `base_url`. The OpenAI-compatible default is `/chat/completions`. */
  path?: string;
}

/** What one converse call does when a provider fails. `stay` keeps to the current rung. */
export interface ModelRetryPolicy {
  /** Tries on one rung before the next candidate, or before giving up. */
  attempts: number;
  /** First wait after a failed try. It doubles on each retry of the same rung. */
  backoffMs: number;
  /** `next_rung` also tries the remaining ladder rungs, then the agent's `fallback` rungs. */
  onOutage: "stay" | "next_rung";
}

export const DEFAULT_MODEL_RETRY: ModelRetryPolicy = { attempts: 3, backoffMs: 100, onOutage: "stay" };

export interface AgentSettings {
  framework: string;
  modelLadder: ModelRef[];
  /** Backup rungs, tried after the ladder when a provider is down. They never move the ladder. */
  fallback?: ModelRef[];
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
  schedule: string;
  says: string;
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
  modelRetry: ModelRetryPolicy;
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
  "model_retry",
]);

const RETRY_KEYS = new Set(["attempts", "backoff_ms", "on_outage"]);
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
    throw new Error("Refusing a raw secret in configuration.");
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

function readYaml(file: string): { value: Record<string, unknown>; text: string; node: NonNullable<ReturnType<typeof parseConfigText>["node"]> } {
  const text = readFileSync(file, "utf8");
  const parsed = parseConfigText(file, text);
  if (parsed.errors.length > 0 || parsed.node === null || !isRecord(parsed.value)) {
    throw new ConfigBoundaryError(parsed.errors.join("\n"));
  }
  walkSecrets(parsed.value, "");
  return { value: parsed.value, text, node: parsed.node };
}

function rejectUnknown(
  file: string,
  text: string,
  node: ReturnType<typeof parseConfigText>["node"],
  allowed: ReadonlySet<string>,
  parent: string,
  rule: string,
): void {
  const errors = unknownKeyErrors(file, text, node, allowed, parent, rule);
  if (errors.length > 0) throw new ConfigBoundaryError(errors.join("\n"));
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

const RUNG_KEYS = new Set(["provider", "name", "max_tokens", "input_per_million", "output_per_million"]);

function childNode(node: ConfigMap | null, key: string): unknown {
  if (node === null) return null;
  for (const pair of node.items) {
    if (pair.key?.value === key) return pair.value;
  }
  return null;
}

function mapsIn(node: unknown): ConfigMap[] {
  const direct = asConfigMap(node);
  if (direct) return [direct];
  if (node === null || typeof node !== "object" || !("items" in node)) return [];
  const items = (node as { items?: readonly unknown[] }).items;
  if (!Array.isArray(items)) return [];
  return items.flatMap((item) => {
    const map = asConfigMap(item);
    return map ? [map] : [];
  });
}

function rejectLadder(file: string, text: string, agentNode: ConfigMap | null): void {
  for (const key of ["model_ladder", "fallback"]) {
    for (const rung of mapsIn(childNode(agentNode, key))) {
      rejectUnknown(file, text, rung, RUNG_KEYS, "model rung", "unknown configuration key");
    }
  }
}

function modelRef(value: unknown): ModelRef {
  if (!isRecord(value)) throw new Error("Every model rung must be { provider, name }");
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
  throw new Error(unknownProviderMessage());
}

/** Names the registry. The rejected provider is omitted so a secret-shaped id is not echoed. */
export function unknownProviderMessage(): string {
  return `Unknown provider. Built-ins are ${BUILT_IN_ADAPTERS.join(" and ")}. Add a providers entry or a module path.`;
}

/**
 * A credential header, or a literal that itself looks like a credential, must be `env:NAME`.
 * A routing value such as `anthropic` stays a literal. The result does not repeat the value.
 */
export function credentialHeaderNeedsEnv(name: string, value: string): boolean {
  const credential = /(authorization|api[-_]?key|secret|token|password|credential)/i;
  const raw = /^(sk-|AKIA|ASIA|xox[baprs]-|ghp_|github_pat_|-----BEGIN )/;
  if (/^env:[A-Za-z_][A-Za-z0-9_]*$/.test(value)) return false;
  return credential.test(name) || credential.test(value) || raw.test(value);
}

function stringMap(value: unknown, label: string): Record<string, string> {
  if (value === undefined) return {};
  if (!isRecord(value)) throw new Error(`${label} must be a mapping`);
  const headers: Record<string, string> = {};
  for (const [name, header] of Object.entries(value)) {
    if (name.trim() === "" || typeof header !== "string") {
      throw new Error(`${label}.${name} must be a string`);
    }
    if (credentialHeaderNeedsEnv(name, header)) {
      throw new Error(`${label}.${name} must be an env:NAME reference`);
    }
    writeAt(headers, name, header);
  }
  return headers;
}

function providersFrom(
  value: unknown,
  doc: { file: string; text: string; node: ConfigMap | null },
): Record<string, ProviderConfig> {
  if (value === undefined) return {};
  if (!isRecord(value)) throw new Error("providers must be a mapping");
  const providersNode = asConfigMap(childNode(doc.node, "providers"));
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
    rejectUnknown(doc.file, doc.text, asConfigMap(childNode(providersNode, id)), allowed, `providers.${id}`, "unknown configuration key");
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

function agentSettings(value: unknown, current?: AgentSettings): AgentSettings {
  if (!isRecord(value)) throw new Error("Agent settings must be a mapping");
  const ladderSource = value.model_ladder ?? current?.modelLadder;
  if (!Array.isArray(ladderSource) || ladderSource.length === 0) {
    throw new Error("An agent needs a model ladder with at least one rung");
  }
  const step = value.step_up_after_failures ?? current?.stepUpAfterFailures;
  if (typeof step !== "number" || !Number.isInteger(step) || step < 1 || step > 10) {
    throw new Error("step_up_after_failures must be an integer from 1 to 10");
  }
  const framework = value.framework ?? current?.framework;
  if (typeof framework !== "string" || !framework) {
    throw new Error("Agent framework is missing");
  }
  const maxTokens = value.max_tokens ?? current?.maxTokens;
  if (maxTokens !== undefined && (typeof maxTokens !== "number" || !Number.isInteger(maxTokens) || maxTokens < 1)) {
    throw new Error("max_tokens must be a positive integer");
  }
  if (value.fallback !== undefined && !Array.isArray(value.fallback)) {
    throw new Error("fallback must be a list of model rungs");
  }
  const backup = Array.isArray(value.fallback) ? value.fallback.map(modelRef) : (current?.fallback ?? []);
  return {
    framework,
    modelLadder: ladderSource.map(modelRef),
    fallback: backup,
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

function modelRetryFrom(value: unknown, doc: { file: string; text: string; node: ConfigMap | null }): ModelRetryPolicy {
  if (value === undefined) return DEFAULT_MODEL_RETRY;
  if (!isRecord(value)) throw new Error("model_retry must be a mapping");
  rejectUnknown(doc.file, doc.text, asConfigMap(childNode(doc.node, "model_retry")), RETRY_KEYS, "model_retry", "unknown configuration key");
  const attempts = value.attempts ?? DEFAULT_MODEL_RETRY.attempts;
  if (typeof attempts !== "number" || !Number.isInteger(attempts) || attempts < 1 || attempts > 10) {
    throw new Error("model_retry.attempts must be an integer from 1 to 10");
  }
  const backoffMs = value.backoff_ms ?? DEFAULT_MODEL_RETRY.backoffMs;
  if (typeof backoffMs !== "number" || !Number.isInteger(backoffMs) || backoffMs < 0 || backoffMs > 10_000) {
    throw new Error("model_retry.backoff_ms must be an integer from 0 to 10000");
  }
  const onOutage = value.on_outage ?? DEFAULT_MODEL_RETRY.onOutage;
  if (onOutage !== "stay" && onOutage !== "next_rung") {
    throw new Error("model_retry.on_outage must be stay or next_rung");
  }
  return { attempts, backoffMs, onOutage };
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
    if (!isRecord(entry)) throw new Error("Each routine needs a name");
    const problem = routineSettingsError(entry);
    if (problem !== undefined) throw new Error(problem);
    return { name: entry.name as string, schedule: entry.schedule as string, says: entry.says as string };
  });
}

export function loadConfig(configDir: string, team: string): RuntimeConfig {
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(team)) {
    throw new Error("Team name is not allowed.");
  }
  const baseFile = path.join(configDir, "base.yaml");
  const baseDoc = readYaml(baseFile);
  const base = baseDoc.value;
  rejectUnknown(baseFile, baseDoc.text, baseDoc.node, BASE_KEYS, "the document", "unknown configuration key");
  if (!isRecord(base.bedrock)) throw new Error("bedrock settings are missing");
  rejectUnknown(
    baseFile,
    baseDoc.text,
    asConfigMap(childNode(baseDoc.node, "bedrock")),
    BEDROCK_KEYS,
    "bedrock",
    "unknown configuration key",
  );
  const region = configuredRegion(base.bedrock.region);
  const mode = bedrockMode(base.bedrock.mode);
  const providers = providersFrom(base.providers, { file: baseFile, text: baseDoc.text, node: baseDoc.node });
  const spendCap = base.bedrock.spend_cap_usd;
  if (spendCap !== undefined && (typeof spendCap !== "number" || !Number.isFinite(spendCap) || spendCap < 0)) {
    throw new Error("bedrock.spend_cap_usd must be a non-negative number");
  }
  let gateCommand = "trio check";
  if (base.gate !== undefined) {
    if (!isRecord(base.gate) || typeof base.gate.command !== "string" || base.gate.command.trim() === "") {
      throw new Error("gate.command must be a command string");
    }
    rejectUnknown(
      baseFile,
      baseDoc.text,
      asConfigMap(childNode(baseDoc.node, "gate")),
      new Set(["command"]),
      "gate",
      "unknown configuration key",
    );
    gateCommand = base.gate.command;
  }
  let repositoryName = "gwasan/trio";
  let repositoryUrl: string | undefined;
  if (base.repository !== undefined) {
    if (!isRecord(base.repository) || typeof base.repository.name !== "string" || base.repository.name.trim() === "") {
      throw new Error("repository.name is missing");
    }
    rejectUnknown(
      baseFile,
      baseDoc.text,
      asConfigMap(childNode(baseDoc.node, "repository")),
      new Set(["name", "url"]),
      "repository",
      "unknown configuration key",
    );
    repositoryName = base.repository.name;
    if (base.repository.url !== undefined) {
      if (typeof base.repository.url !== "string" || base.repository.url.trim() === "") {
        throw new Error("repository.url must be a URL");
      }
      repositoryUrl = base.repository.url;
    }
  }
  if (!isRecord(base.agents)) throw new Error("agents are missing");
  const agentsNode = mapChild(baseDoc.node, "agents");
  for (const role of ["chief_of_staff", "engineer", "tester"] as const) {
    rejectLadder(baseFile, baseDoc.text, mapChild(agentsNode, role));
  }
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
  let overlayDoc: ReturnType<typeof readYaml> | undefined;
  try {
    overlayDoc = readYaml(teamFile);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") throw error;
  }
  const overlay = overlayDoc?.value ?? {};
  if (overlayDoc) {
  rejectUnknown(
    teamFile,
    overlayDoc.text,
    overlayDoc.node,
    OVERLAY_KEYS,
    "the document",
    "a team overlay cannot change approval rules, the state machine, or platform checks",
  );
  if (overlay.team !== undefined && overlay.team !== team) {
    throw new Error("Team overlay does not match its folder.");
  }
  if (overlay.agents !== undefined) {
    if (!isRecord(overlay.agents)) throw new Error("Overlay agents must be a mapping");
    const agentsNode = mapChild(overlayDoc.node, "agents");
    rejectUnknown(teamFile, overlayDoc.text, agentsNode, new Set(["chief_of_staff", "engineer", "tester"]), "agents", "unknown agent");
    for (const role of ["chief_of_staff", "engineer", "tester"] as const) {
      const settings =
        role === "chief_of_staff"
          ? overlay.agents.chief_of_staff
          : role === "engineer"
            ? overlay.agents.engineer
            : overlay.agents.tester;
      if (settings === undefined) continue;
      if (!isRecord(settings)) throw new Error("Overlay agent settings must be a mapping");
      const roleNode = mapChild(agentsNode, role);
      rejectUnknown(
        teamFile,
        overlayDoc.text,
        roleNode,
        OVERLAY_AGENT_KEYS,
        `agents.${role}`,
        "a team overlay cannot set this agent field",
      );
      rejectLadder(teamFile, overlayDoc.text, roleNode);
      const current = readAt<AgentSettings>(agents, role);
      if (!current) throw new Error("Unknown agent in overlay.");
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
  }

  let routines = routinesFrom(overlay.routines);
  const routinesFile = path.join(configDir, "teams", team, "routines.yaml");
  try {
    const routineDoc = readYaml(routinesFile);
    rejectUnknown(
      routinesFile,
      routineDoc.text,
      routineDoc.node,
      new Set(["routines"]),
      "the document",
      "routines.yaml cannot set an unknown key",
    );
    routines = [...routines, ...routinesFrom(routineDoc.value.routines)];
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") throw error;
  }

  const prices = pricesFrom(base.bedrock.prices);
  for (const agent of Object.values(agents)) {
    for (const rung of [...agent.modelLadder, ...(agent.fallback ?? [])]) {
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
    modelRetry: modelRetryFrom(base.model_retry, { file: baseFile, text: baseDoc.text, node: baseDoc.node }),
    configDir,
  };
}
