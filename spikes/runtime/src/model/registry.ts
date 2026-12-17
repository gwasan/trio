import { isBuiltInAdapter, type BuiltInAdapter } from "@trio/runtime";
import { providerDefinition, unknownProviderMessage, type ProviderConfig, type RuntimeConfig } from "../config.js";
import { importConfiguredModule, path } from "../scheduler.js";
import { OpenAICompatibleClient } from "./openai-compatible.js";
import { guardProvider } from "./redact.js";
import { normaliseProviderResponse } from "./reply.js";
import type { BedrockConverseClient, ConverseRequest, ConverseResponse } from "./types.js";

export interface ModelProvider {
  converse(request: ConverseRequest): Promise<ConverseResponse>;
}

export interface ProviderModuleOptions {
  id: string;
  baseUrl?: string;
  apiKey?: string;
  headers: Record<string, string>;
  path?: string;
  region: string;
}

function isProvider(value: unknown): value is ModelProvider {
  return typeof value === "object" && value !== null && "converse" in value && typeof value.converse === "function";
}

function moduleFile(adapter: string, configDir: string | undefined): string {
  if (path.isAbsolute(adapter)) return adapter;
  if (!configDir) throw new Error(`Provider module ${adapter} needs the configuration directory`);
  return path.resolve(configDir, adapter);
}

async function loadModule(file: string, options: ProviderModuleOptions): Promise<ModelProvider> {
  const loaded = await importConfiguredModule(file);
  const create = loaded.createProvider;
  if (typeof create !== "function") {
    throw new Error(`Provider module ${file} must export createProvider`);
  }
  const created: unknown = await (create as (input: ProviderModuleOptions) => unknown)(options);
  if (!isProvider(created)) {
    throw new Error(`Provider module ${file} createProvider must return an object with converse`);
  }
  return created;
}

async function instantiate(
  id: string,
  definition: ProviderConfig,
  config: RuntimeConfig,
  options: { configDir?: string; bedrock: () => ModelProvider },
): Promise<ModelProvider> {
  const client = await buildProvider(id, definition, config, options);
  return guardProvider(client, definition);
}

type BuiltInFactory = (id: string, definition: ProviderConfig, options: { bedrock: () => ModelProvider }) => ModelProvider;

/** Typed on the adapter list, so a built-in id cannot exist without a factory. */
const BUILT_IN_FACTORIES: Record<BuiltInAdapter, BuiltInFactory> = {
  bedrock: (_id, _definition, options) => options.bedrock(),
  "openai-compatible": (id, definition) => OpenAICompatibleClient.fromConfig(id, definition),
};

function builtInFactory(adapter: BuiltInAdapter): BuiltInFactory {
  switch (adapter) {
    case "bedrock":
      return BUILT_IN_FACTORIES.bedrock;
    case "openai-compatible":
      return BUILT_IN_FACTORIES["openai-compatible"];
  }
}

async function buildProvider(
  id: string,
  definition: ProviderConfig,
  config: RuntimeConfig,
  options: { configDir?: string; bedrock: () => ModelProvider },
): Promise<ModelProvider> {
  if (isBuiltInAdapter(definition.adapter)) return builtInFactory(definition.adapter)(id, definition, options);
  const file = moduleFile(definition.adapter, options.configDir ?? config.configDir);
  return loadModule(file, {
    id,
    baseUrl: definition.baseUrl,
    apiKey: definition.apiKey,
    headers: definition.headers,
    path: definition.path,
    region: config.region,
  });
}

/**
 * Builds one client per registry key. Built-ins are `bedrock` and `openai-compatible`.
 * Any other adapter is a module path and needs no change in this file.
 */
export async function createProviderRegistry(
  config: RuntimeConfig,
  options: { configDir?: string; bedrock: () => ModelProvider },
): Promise<Map<string, ModelProvider>> {
  const ids = new Set<string>(Object.keys(config.providers));
  for (const agent of Object.values(config.agents)) {
    for (const rung of [...agent.modelLadder, ...(agent.fallback ?? [])]) ids.add(rung.provider);
  }
  const map = new Map<string, ModelProvider>();
  for (const id of ids) {
    map.set(id, await instantiate(id, providerDefinition(config.providers, id), config, options));
  }
  return map;
}

/**
 * Dispatches a converse call by `request.provider`. The loader runs once.
 */
export class RegistryClient implements BedrockConverseClient {
  private pending?: Promise<ReadonlyMap<string, ModelProvider>>;

  constructor(private readonly load: () => Promise<ReadonlyMap<string, ModelProvider>>) {}

  async converse(request: ConverseRequest): Promise<ConverseResponse> {
    this.pending ??= this.load();
    const registry = await this.pending;
    const key = request.provider ?? "bedrock";
    const client = registry.get(key);
    if (!client) {
      throw new Error(unknownProviderMessage());
    }
    return normaliseProviderResponse(await client.converse(request));
  }
}
