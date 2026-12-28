import {
  createModelProvider,
  type ModelCompletion,
  type ModelProvider,
  type ModelRequest,
  type ToolConversationRequest,
  type ToolConversationResponse,
} from "../../model-provider/src/index.ts";

function bedrockRegion(): string {
  return process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION ?? "";
}

function listedModels(preferred?: string): string[] {
  const named = preferred ?? process.env.TRIO_MODEL ?? "";
  const listed = (process.env.TRIO_MODELS ?? "")
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part !== "");
  const models = named === "" ? listed : [named, ...listed.filter((id) => id !== named)];
  return [...new Set(models)];
}

function wantsBedrock(): boolean {
  const selected = process.env.TRIO_PROVIDER ?? "";
  if (selected === "bedrock") return true;
  return selected === "" && bedrockRegion() !== "";
}

function bedrockCredentials():
  | {
      accessKeyId: string;
      secretAccessKey: string;
      sessionToken?: string;
    }
  | undefined {
  const accessKeyId = process.env.AWS_ACCESS_KEY_ID ?? "";
  const secretAccessKey = process.env.AWS_SECRET_ACCESS_KEY ?? "";
  if (accessKeyId === "" || secretAccessKey === "") return undefined;
  return {
    accessKeyId,
    secretAccessKey,
    ...(process.env.AWS_SESSION_TOKEN === undefined ? {} : { sessionToken: process.env.AWS_SESSION_TOKEN }),
  };
}

function withModelFallback(providers: readonly ModelProvider[]): ModelProvider {
  const primary = providers[0];
  if (primary === undefined) {
    throw new Error("Fix: set TRIO_MODEL or TRIO_MODELS.");
  }
  if (providers.length === 1) return primary;
  return {
    id: primary.id,
    modelId: primary.modelId,
    async complete(request: ModelRequest): Promise<string> {
      let lastError: unknown;
      for (const provider of providers) {
        try {
          return await provider.complete(request);
        } catch (error) {
          lastError = error;
        }
      }
      throw lastError instanceof Error ? lastError : new Error("Fix: every configured model failed.");
    },
    async completeDetailed(request: ModelRequest): Promise<ModelCompletion> {
      let lastError: unknown;
      for (const provider of providers) {
        try {
          if (provider.completeDetailed !== undefined) return await provider.completeDetailed(request);
          return { text: await provider.complete(request) };
        } catch (error) {
          lastError = error;
        }
      }
      throw lastError instanceof Error ? lastError : new Error("Fix: every configured model failed.");
    },
    ...(providers.every((provider) => provider.converseTools !== undefined)
      ? {
          async converseTools(request: ToolConversationRequest): Promise<ToolConversationResponse> {
            let lastError: unknown;
            for (const provider of providers) {
              try {
                if (provider.converseTools === undefined) continue;
                return await provider.converseTools(request);
              } catch (error) {
                lastError = error;
              }
            }
            throw lastError instanceof Error ? lastError : new Error("Fix: every configured model failed.");
          },
        }
      : {}),
  };
}

export function createWorkspaceProvider(preferredModel?: string): ModelProvider | undefined {
  const selected = process.env.TRIO_PROVIDER ?? "";
  if (selected === "openai-compatible" || selected === "litellm" || selected === "portkey") {
    const baseUrl = process.env.TRIO_BASE_URL ?? "";
    const modelId = preferredModel ?? process.env.TRIO_MODEL ?? "";
    const apiKey = process.env.TRIO_API_KEY ?? "";
    if (baseUrl === "" || modelId === "" || apiKey === "") return undefined;
    return createModelProvider({
      provider: "openai-compatible",
      settings: { baseUrl, modelId, apiKey },
    });
  }
  if (wantsBedrock()) {
    const models = listedModels(preferredModel);
    const region = bedrockRegion();
    if (models.length === 0 || region === "") return undefined;
    const credentials = bedrockCredentials();
    return withModelFallback(
      models.map((modelId) =>
        createModelProvider({
          provider: "bedrock",
          settings: {
            region,
            modelId,
            ...(credentials === undefined ? {} : { credentials }),
          },
        }),
      ),
    );
  }
  return undefined;
}

export async function completeOrFallback(
  provider: ModelProvider | undefined,
  message: string,
  fallback: string,
  maxTokens = 4096,
): Promise<string> {
  if (provider === undefined) return fallback;
  try {
    const text = (await provider.complete({ message, maxTokens, timeoutMs: 20_000 })).trim();
    return text === "" ? fallback : text;
  } catch {
    return fallback;
  }
}
