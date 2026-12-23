import { createModelProvider, type ModelProvider } from "../../model-provider/src/index.ts";

function bedrockRegion(): string {
  return process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION ?? "";
}

function bedrockModel(): string {
  const named = process.env.TRIO_MODEL ?? "";
  if (named !== "") return named;
  const listed = (process.env.TRIO_MODELS ?? "").split(",").map((part) => part.trim()).filter((part) => part !== "");
  return listed[0] ?? "";
}

function wantsBedrock(): boolean {
  const selected = process.env.TRIO_PROVIDER ?? "";
  if (selected === "bedrock") return true;
  return selected === "" && bedrockRegion() !== "";
}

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
  if (wantsBedrock()) {
    const modelId = bedrockModel();
    const region = bedrockRegion();
    if (modelId === "" || region === "") return undefined;
    const accessKeyId = process.env.AWS_ACCESS_KEY_ID ?? "";
    const secretAccessKey = process.env.AWS_SECRET_ACCESS_KEY ?? "";
    return createModelProvider({
      provider: "bedrock",
      settings: {
        region,
        modelId,
        ...(accessKeyId === "" || secretAccessKey === ""
          ? {}
          : {
              credentials: {
                accessKeyId,
                secretAccessKey,
                ...(process.env.AWS_SESSION_TOKEN === undefined ? {} : { sessionToken: process.env.AWS_SESSION_TOKEN }),
              },
            }),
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
