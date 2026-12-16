import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { repoRoot } from "../../gate/src/repo-root.ts";
import type { ModelTransport, TransportBlock, TransportRequest, TransportResponse } from "./model.ts";

export type ProviderSelection = { readonly provider: string };

const shaped = new Set(["openai-compatible", "litellm", "portkey"]);

/**
 * Loads the spike provider registry by file URL. A static import from platform
 * to spikes is rejected, and the portal image does not contain the spike.
 * Credentials stay env:NAME references. This module does not read a raw key.
 */
export function providerSelection(): ProviderSelection | undefined {
  const provider = process.env.TRIO_PROVIDER?.trim() ?? "";
  const mode = process.env.TRIO_BEDROCK_MODE?.trim() ?? "";
  if (provider === "bedrock" || (provider === "" && mode === "aws")) return { provider: "bedrock" };
  if (shaped.has(provider) && shapedReady()) return { provider };
  if (provider === "" && shapedReady()) return { provider: "openai-compatible" };
  return undefined;
}

export function graphicalSpendCapUsd(): number {
  const raw = process.env.TRIO_SPEND_CAP_USD;
  if (raw === undefined || raw === "") return 1;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return 1;
  return Math.min(parsed, 1);
}

export async function openRegistryTransport(): Promise<ModelTransport> {
  const selection = providerSelection();
  if (selection === undefined) throw new Error("No provider is configured.");
  const root = repoRoot(import.meta.url);
  const distSrc = join(root, "spikes", "runtime", "dist", "src");
  ensureRegistryBuild(root);
  const registry = await import(pathToFileURL(join(distSrc, "model", "registry.js")).href);
  const configModule = await import(pathToFileURL(join(distSrc, "config.js")).href);
  const awsModule = await import(pathToFileURL(join(distSrc, "model", "aws-client.js")).href);
  const spendModule = await import(pathToFileURL(join(distSrc, "model", "spend.js")).href);
  if (!isRegistry(registry) || !isConfigModule(configModule) || !isAwsModule(awsModule) || !isSpendModule(spendModule)) {
    throw new Error("The provider registry could not be loaded.");
  }
  const loaded = configModule.loadConfig(join(root, "spikes", "runtime", "config"), "payments");
  const readable = readLoaded(loaded);
  const region = regionOverride() ?? readable.region;
  const modelId = modelOverride() ?? readable.modelId;
  const mode = process.env.TRIO_BEDROCK_MODE === "fake" ? "fake" : "aws";
  const config = configFor(loaded, selection);
  const profile = readable.bedrockProfile;
  const client = new registry.RegistryClient(() =>
    registry.createProviderRegistry(config, {
      configDir: join(root, "spikes", "runtime", "config"),
      bedrock: () =>
        awsModule.createBedrockClient(
          { mode, region, ...(profile === undefined ? {} : { profile }) },
          { async converse() { throw new Error("Bedrock mode is fake. Set TRIO_BEDROCK_MODE=aws to call the registry."); } },
        ),
    }),
  );
  const meter = new spendModule.SpendMeter(client, readable.prices, graphicalSpendCapUsd());
  return {
    modelId,
    provider: selection.provider,
    region,
    spentUsd: () => meter.spentUsd(),
    async converse(request) {
      const value = await meter.converse(toRegistryRequest(request));
      const response = readResponse(value);
      if (response === undefined) throw new Error("The provider returned no message.");
      return response;
    },
  };
}

function shapedReady(): boolean {
  const base = process.env.TRIO_BASE_URL ?? "";
  const keyEnv = process.env.TRIO_API_KEY_ENV ?? "";
  return /^https?:\/\//.test(base) && /^[A-Z][A-Z0-9_]{0,63}$/.test(keyEnv);
}

function ensureRegistryBuild(root: string): void {
  const spike = join(root, "spikes", "runtime");
  const built = join(spike, "dist", "src", "model", "registry.js");
  if (existsSync(built)) return;
  const tsc = join(spike, "node_modules", "typescript", "bin", "tsc");
  const result = spawnSync(process.execPath, [tsc, "-p", "tsconfig.json"], { cwd: spike, encoding: "utf8" });
  if (result.status !== 0 || !existsSync(built)) throw new Error("The provider registry could not be built.");
}

function configFor(loaded: unknown, selection: ProviderSelection): unknown {
  if (selection.provider === "bedrock") return loaded;
  const baseUrl = process.env.TRIO_BASE_URL ?? "";
  const keyEnv = process.env.TRIO_API_KEY_ENV ?? "";
  if (!baseUrl.startsWith("http") || !/^[A-Z][A-Z0-9_]{0,63}$/.test(keyEnv)) {
    throw new Error("An OpenAI-compatible provider needs TRIO_BASE_URL and TRIO_API_KEY_ENV.");
  }
  const record = loaded as Record<string, unknown>;
  const providers = isRecord(record.providers) ? record.providers : {};
  return {
    ...record,
    providers: {
      ...providers,
      [selection.provider]: {
        adapter: "openai-compatible",
        baseUrl,
        apiKey: `env:${keyEnv}`,
        headers: {},
      },
    },
  };
}

type Loaded = {
  readonly region: string;
  readonly bedrockProfile?: string;
  readonly prices: Readonly<Record<string, { inputPerMillion: number; outputPerMillion: number }>>;
  readonly modelId: string;
};

function readLoaded(value: unknown): Loaded {
  if (!isRecord(value) || typeof value.region !== "string") throw new Error("The provider registry configuration has no region.");
  const agents = isRecord(value.agents) ? value.agents : undefined;
  const chief = agents !== undefined && isRecord(agents.chief_of_staff) ? agents.chief_of_staff : undefined;
  const ladder = chief !== undefined && Array.isArray(chief.modelLadder) ? chief.modelLadder : [];
  const first = ladder[0];
  const modelId = isRecord(first) && typeof first.name === "string" ? first.name : "";
  if (modelId === "" || !isRecord(value.prices)) throw new Error("The provider registry configuration has no model.");
  const profile = typeof value.bedrockProfile === "string" ? value.bedrockProfile : undefined;
  return {
    region: value.region,
    prices: value.prices as Loaded["prices"],
    modelId,
    ...(profile === undefined ? {} : { bedrockProfile: profile }),
  };
}

function toRegistryRequest(request: TransportRequest): unknown {
  return {
    modelId: request.modelId,
    provider: request.provider,
    region: request.region,
    system: request.system,
    messages: request.messages,
    tools: request.tools,
    maxTokens: request.maxTokens,
  };
}

function readResponse(value: unknown): TransportResponse | undefined {
  if (!isRecord(value) || !isRecord(value.output) || !isRecord(value.output.message)) return undefined;
  if (!Array.isArray(value.output.message.content)) return undefined;
  const blocks = readBlocks(value.output.message.content);
  const response: TransportResponse = {
    stopReason: typeof value.stopReason === "string" ? value.stopReason : "end_turn",
    output: { message: { role: "assistant", content: blocks } },
  };
  return response;
}

function readBlocks(content: readonly unknown[]): TransportBlock[] {
  const blocks: TransportBlock[] = [];
  for (const block of content) {
    if (!isRecord(block)) continue;
    if (typeof block.text === "string") blocks.push({ text: block.text });
    if (!isRecord(block.toolUse)) continue;
    if (typeof block.toolUse.name !== "string" || typeof block.toolUse.toolUseId !== "string") continue;
    blocks.push({ toolUse: { toolUseId: block.toolUse.toolUseId, name: block.toolUse.name, input: block.toolUse.input } });
  }
  return blocks;
}

function regionOverride(): string | undefined {
  const value = process.env.TRIO_REGION;
  if (value !== undefined && /^[a-z]{2}(-[a-z0-9]+)+$/.test(value)) return value;
  return undefined;
}

function modelOverride(): string | undefined {
  const value = process.env.TRIO_MODEL;
  if (value !== undefined && /^[A-Za-z0-9._:-]{1,128}$/.test(value)) return value;
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

type RegistryModule = {
  createProviderRegistry: (config: unknown, options: unknown) => Promise<unknown>;
  RegistryClient: new (load: () => Promise<unknown>) => { converse(request: unknown): Promise<unknown> };
};

type ConfigModule = { loadConfig: (configDir: string, team: string) => unknown };

type AwsModule = {
  createBedrockClient: (
    config: { mode: "fake" | "aws"; region: string; profile?: string },
    fake: { converse(request: unknown): Promise<unknown> },
  ) => { converse(request: unknown): Promise<unknown> };
};

type SpendModule = {
  SpendMeter: new (
    inner: { converse(request: unknown): Promise<unknown> },
    prices: Readonly<Record<string, { inputPerMillion: number; outputPerMillion: number }>>,
    capUsd: number,
  ) => { spentUsd(): number; converse(request: unknown): Promise<unknown> };
};

function isRegistry(value: unknown): value is RegistryModule {
  return isRecord(value) && typeof value.createProviderRegistry === "function" && typeof value.RegistryClient === "function";
}

function isConfigModule(value: unknown): value is ConfigModule {
  return isRecord(value) && typeof value.loadConfig === "function";
}

function isAwsModule(value: unknown): value is AwsModule {
  return isRecord(value) && typeof value.createBedrockClient === "function";
}

function isSpendModule(value: unknown): value is SpendModule {
  return isRecord(value) && typeof value.SpendMeter === "function";
}
