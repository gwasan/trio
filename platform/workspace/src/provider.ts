import { createModelProvider, type ModelProvider } from "../../model-provider/src/index.ts";

export function createWorkspaceProvider(): ModelProvider | undefined {
  const selected = process.env.TRIO_PROVIDER ?? "";
  if (selected === "openai-compatible" || selected === "litellm" || selected === "portkey") {
    const baseUrl = process.env.TRIO_BASE_URL ?? "";
    const modelId = process.env.TRIO_MODEL ?? "";
    const apiKey = process.env.TRIO_API_KEY ?? "";
    if (baseUrl === "" || modelId === "" || apiKey === "") return undefined;
    return createModelProvider({
      provider: "openai-compatible",
      settings: { baseUrl, modelId, apiKey },
    });
  }
  if (selected === "bedrock") {
    const accessKeyId = process.env.AWS_ACCESS_KEY_ID ?? "";
    const secretAccessKey = process.env.AWS_SECRET_ACCESS_KEY ?? "";
    const modelId = process.env.TRIO_MODEL ?? "";
    const region = process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION ?? "";
    if (accessKeyId === "" || secretAccessKey === "" || modelId === "" || region === "") return undefined;
    return createModelProvider({
      provider: "bedrock",
      settings: {
        region,
        modelId,
        credentials: {
          accessKeyId,
          secretAccessKey,
          ...(process.env.AWS_SESSION_TOKEN === undefined ? {} : { sessionToken: process.env.AWS_SESSION_TOKEN }),
        },
      },
    });
  }
  return undefined;
}

export async function completeOrFallback(
  provider: ModelProvider | undefined,
  message: string,
  fallback: string,
): Promise<string> {
  if (provider === undefined) return fallback;
  try {
    const text = (await provider.complete({ message, maxTokens: 256 })).trim();
    return text === "" ? fallback : text;
  } catch {
    return fallback;
  }
}
