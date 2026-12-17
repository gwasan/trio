import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { repoRoot } from "../../gate/src/repo-root.ts";
import { loadCatalog } from "./catalog.ts";
import type { ModelTransport, TransportBlock, TransportRequest, TransportResponse } from "./model.ts";
import { catalogFile } from "./paths.ts";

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
      const response = adaptRegistryResponse(value);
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

export function spikeSetupNeeded(spike: string): { install: boolean; build: boolean } {
  const tsc = join(spike, "node_modules", "typescript", "bin", "tsc");
  const sdk = join(spike, "node_modules", "@aws-sdk", "client-bedrock-runtime", "package.json");
  const built = join(spike, "dist", "src", "model", "registry.js");
  const install = !existsSync(tsc) || !existsSync(sdk);
  const build = install || !existsSync(built) || sourcesNewer(spike, built);
  return { install, build };
}

function ensureRegistryBuild(root: string): void {
  const spike = join(root, "spikes", "runtime");
  const plan = spikeSetupNeeded(spike);
  if (!plan.install && !plan.build) return;
  if (plan.install) {
    const installed = spawnSync("npm", ["ci", "--prefix", spike], { cwd: root, encoding: "utf8" });
    if (installed.status !== 0) {
      throw new Error("The provider registry dependencies could not be installed. Run npm ci --prefix spikes/runtime.");
    }
  }
  const tsc = join(spike, "node_modules", "typescript", "bin", "tsc");
  const built = join(spike, "dist", "src", "model", "registry.js");
  const result = spawnSync(process.execPath, [tsc, "-p", "tsconfig.json"], { cwd: spike, encoding: "utf8" });
  if (result.status !== 0 || !existsSync(built)) throw new Error("The provider registry could not be built.");
}

function sourcesNewer(spike: string, built: string): boolean {
  const builtAt = statSync(built).mtimeMs;
  return latestMtime(join(spike, "src")) > builtAt || statSync(join(spike, "tsconfig.json")).mtimeMs > builtAt;
}

function latestMtime(dir: string): number {
  let latest = 0;
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const info = statSync(path);
    latest = Math.max(latest, info.isDirectory() ? latestMtime(path) : info.mtimeMs);
  }
  return latest;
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
  const prepared = normaliseRegistryRequest(request);
  return {
    modelId: prepared.modelId,
    provider: prepared.provider,
    region: prepared.region,
    system: prepared.system,
    messages: prepared.messages,
    tools: prepared.tools,
    maxTokens: prepared.maxTokens,
    ...(prepared.toolChoice === undefined ? {} : { toolChoice: prepared.toolChoice }),
  };
}

/**
 * The registry is the last place a tool call can be rewritten before Bedrock
 * sees it. Data tools accept no arguments, so their input is an empty object.
 * A render input that is not a JSON object is rejected here and is not sent.
 */
export function normaliseRegistryRequest(request: TransportRequest): TransportRequest {
  return {
    ...request,
    messages: request.messages.map((message) => ({
      role: message.role,
      content: message.content.map((block) => normaliseOutgoingToolUse(block)),
    })),
  };
}

function normaliseOutgoingToolUse(block: TransportBlock): TransportBlock {
  if (!("toolUse" in block)) return block;
  const name = block.toolUse.name;
  if (name !== "render") return { toolUse: { toolUseId: block.toolUse.toolUseId, name, input: {} } };
  const input = objectInput(block.toolUse.input);
  if (input === undefined) throw new Error("toolUse.input is invalid");
  return { toolUse: { toolUseId: block.toolUse.toolUseId, name, input } };
}

function objectInput(input: unknown): Record<string, unknown> | undefined {
  if (typeof input === "string") {
    const parsed = parseJson(stripChannelReasoning(input));
    return isRecord(parsed) ? parsed : undefined;
  }
  return isRecord(input) ? input : undefined;
}

/** One normalisation of a registry reply, then the caller validates it. */
export function adaptRegistryResponse(value: unknown): TransportResponse | undefined {
  const response = readResponse(value);
  if (response === undefined) return undefined;
  return { ...normaliseProviderResponse(response), raw: response };
}

export function normaliseProviderResponse(response: TransportResponse): TransportResponse {
  return {
    ...response,
    output: {
      message: {
        role: "assistant",
        content: response.output.message.content.map((block) => normaliseBlock(block)),
      },
    },
  };
}

export function normaliseToolName(name: string): string {
  const at = name.indexOf("<|");
  return (at === -1 ? name : name.slice(0, at)).trim();
}

export function normaliseRenderInput(input: Record<string, unknown>): Record<string, unknown> {
  const next: Record<string, unknown> = { ...liftToolWrapper(input) };
  if (typeof next.components === "string") {
    const parsed = parseJson(stripChannelReasoning(next.components));
    if (parsed !== undefined) next.components = parsed;
  }
  if (Array.isArray(next.components)) {
    const components = next.components.map((item) => normaliseComponent(item));
    if (components.length === 1 && isRecord(components[0]) && components[0].id !== "root") {
      next.components = [{ ...components[0], id: "root" }];
    } else {
      next.components = components;
    }
  }
  return next;
}

function readResponse(value: unknown): TransportResponse | undefined {
  if (!isRecord(value) || !isRecord(value.output) || !isRecord(value.output.message)) return undefined;
  if (!Array.isArray(value.output.message.content)) return undefined;
  const blocks = readBlocks(value.output.message.content);
  const usage = readUsage(value.usage);
  const response: TransportResponse = {
    stopReason: typeof value.stopReason === "string" ? value.stopReason : "end_turn",
    output: { message: { role: "assistant", content: blocks } },
    ...(usage === undefined ? {} : { usage }),
  };
  return response;
}

function readUsage(value: unknown): { inputTokens: number; outputTokens: number } | undefined {
  if (!isRecord(value) || typeof value.inputTokens !== "number" || typeof value.outputTokens !== "number") return undefined;
  if (!Number.isFinite(value.inputTokens) || !Number.isFinite(value.outputTokens)) return undefined;
  return { inputTokens: value.inputTokens, outputTokens: value.outputTokens };
}

function normaliseBlock(block: TransportBlock): TransportBlock {
  if (!("toolUse" in block)) return block;
  return {
    toolUse: {
      toolUseId: block.toolUse.toolUseId,
      name: normaliseToolName(block.toolUse.name),
      input: normaliseToolInput(block.toolUse.input),
    },
  };
}

function normaliseToolInput(input: unknown): unknown {
  const record = recordFrom(input);
  return record === undefined ? input : normaliseRenderInput(record);
}

function recordFrom(input: unknown): Record<string, unknown> | undefined {
  if (typeof input === "string") {
    const parsed = parseJson(stripChannelReasoning(input));
    return isRecord(parsed) ? parsed : undefined;
  }
  return isRecord(input) ? input : undefined;
}

function liftToolWrapper(input: Record<string, unknown>): Record<string, unknown> {
  if ("components" in input) return input;
  if (typeof input.component === "string" || typeof input.type === "string") {
    return { title: typeof input.title === "string" ? input.title : "Answer", components: [input] };
  }
  for (const [key, value] of Object.entries(input)) {
    if (key === "title" || key === "messages" || !isRecord(value)) continue;
    if (!("components" in value) && typeof value.component !== "string" && typeof value.type !== "string") continue;
    const rest: Record<string, unknown> = { ...input };
    delete rest[key];
    const title = typeof rest.title === "string" ? rest.title : typeof value.title === "string" ? value.title : "Answer";
    if ("components" in value) return { ...value, ...rest, title };
    return { ...rest, title, components: [value] };
  }
  return input;
}

function normaliseComponent(value: unknown): unknown {
  if (!isRecord(value)) return value;
  return alignRows(normaliseGroups(coerceNumbers(canonicalComponent(renameType(liftProps(value))))));
}

function liftProps(record: Record<string, unknown>): Record<string, unknown> {
  if (!isRecord(record.props)) return record;
  const next: Record<string, unknown> = { ...record };
  for (const [key, child] of Object.entries(record.props)) {
    if (key === "props" || key in record) continue;
    next[key] = child;
  }
  delete next.props;
  return next;
}

function canonicalComponent(record: Record<string, unknown>): Record<string, unknown> {
  const next: Record<string, unknown> = { ...record };
  if (typeof next.id === "string" && next.id.toLowerCase() === "root") next.id = "root";
  const name = next.component;
  if (typeof name !== "string") return next;
  const ids = loadCatalog(catalogFile()).components.map((component) => component.id);
  if (ids.includes(name)) return next;
  const folded = ids.filter((id) => id.toLowerCase() === name.toLowerCase());
  const canonical = folded.length === 1 ? folded[0] : undefined;
  if (canonical !== undefined) next.component = canonical;
  return next;
}

function coerceNumbers(record: Record<string, unknown>): Record<string, unknown> {
  const name = record.component;
  if (typeof name !== "string") return record;
  const entry = loadCatalog(catalogFile()).components.find((component) => component.id === name);
  if (entry === undefined) return record;
  const next: Record<string, unknown> = { ...record };
  for (const [key, schema] of Object.entries(entry.properties)) {
    if (key in next) next[key] = coerceValue(next[key], schema);
  }
  return next;
}

function coerceValue(value: unknown, schema: unknown): unknown {
  if (!isRecord(schema)) return value;
  if ((schema.$ref === "#/$defs/text" || schema.$ref === "#/$defs/longText" || schema.type === "string") && typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  if ((schema.type === "number" || schema.type === "integer") && typeof value === "string" && /^-?\d+(\.\d+)?$/.test(value)) {
    const number = Number(value);
    return Number.isFinite(number) ? number : value;
  }
  if (schema.type === "array" && Array.isArray(value)) return value.map((item) => coerceValue(item, schema.items));
  if (schema.type === "object" && isRecord(value) && isRecord(schema.properties)) {
    const copy: Record<string, unknown> = { ...value };
    for (const [key, child] of Object.entries(schema.properties)) {
      if (key in copy) copy[key] = coerceValue(copy[key], child);
    }
    return copy;
  }
  return value;
}

function normaliseGroups(record: Record<string, unknown>): Record<string, unknown> {
  if (Array.isArray(record.groups)) {
    return { ...record, groups: record.groups.map((group) => normaliseGroup(group)) };
  }
  if (!isRecord(record.groups)) return record;
  const groups = Object.entries(record.groups).map(([name, items]) => normaliseGroup({ name, items }));
  return { ...record, groups };
}

function normaliseGroup(value: unknown): unknown {
  if (!isRecord(value)) return value;
  const next: Record<string, unknown> = { ...value };
  if (typeof next.name !== "string" && typeof next.title === "string") {
    next.name = next.title;
    delete next.title;
  }
  if (!Array.isArray(next.items) && Array.isArray(next.rows)) {
    next.items = next.rows;
    delete next.rows;
  }
  return next;
}

function alignRows(record: Record<string, unknown>): Record<string, unknown> {
  if (!Array.isArray(record.rows)) return record;
  const columns = Array.isArray(record.columns) ? record.columns.filter((item): item is string => typeof item === "string") : [];
  return { ...record, rows: record.rows.map((row) => alignRow(row, columns)) };
}

function alignRow(row: unknown, columns: readonly string[]): unknown {
  if (!isRecord(row) || Array.isArray(row.cells) || !isRecord(row.values)) return row;
  const source = row.values;
  const cells = (columns.length > 0 ? columns.map((column) => source[column]) : Object.values(source)).map((value) =>
    typeof value === "string" ? value : typeof value === "number" && Number.isFinite(value) ? String(value) : "",
  );
  const next: Record<string, unknown> = { ...row, cells };
  delete next.values;
  return next;
}

function renameType(record: Record<string, unknown>): Record<string, unknown> {
  if (typeof record.component === "string") {
    if (record.type !== record.component) return record;
    const next: Record<string, unknown> = { ...record };
    delete next.type;
    return next;
  }
  if (typeof record.type !== "string") return record;
  const next: Record<string, unknown> = { ...record, component: record.type };
  delete next.type;
  return next;
}

function stripChannelReasoning(text: string): string {
  return text.replace(/<reasoning>[\s\S]*?<\/reasoning>/gi, "").replace(/<reasoning>[\s\S]*$/gi, "").trim();
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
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
