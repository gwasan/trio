import { converseDetailed, credentialsFromDefaultChain } from "../../../template/app/deploy/bedrock.mjs";

import type { BedrockSettings, ModelCompletion, ModelProvider, ModelRequest } from "./types.ts";

export function createBedrockProvider(settings: BedrockSettings): ModelProvider {
  if (!/^[a-z]{2}-[a-z]+-[0-9]$/.test(settings.region)) {
    throw new Error("Fix: Bedrock region must look like ap-southeast-2.");
  }
  if (!/^\S{1,256}$/.test(settings.modelId)) {
    throw new Error("Fix: set a Bedrock model id.");
  }
  const completeDetailed = async (request: ModelRequest): Promise<ModelCompletion> => {
    const message = request.message.trim();
    if (message === "") throw new Error("Fix: the message must be a short non-empty string.");
    const fetchImpl = settings.fetchImpl ?? fetch;
    const credentials = settings.credentials ?? (await credentialsFromDefaultChain(fetchImpl));
    const completion = (await converseDetailed({
      region: settings.region,
      modelId: settings.modelId,
      message,
      credentials,
      fetchImpl,
      now: settings.now ?? new Date(),
      ...(request.maxTokens === undefined ? {} : { maxTokens: request.maxTokens }),
      ...(request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
    })) as { text: string; stopReason: string };
    return completion.stopReason === ""
      ? { text: completion.text }
      : { text: completion.text, stopReason: completion.stopReason };
  };
  return {
    id: "bedrock",
    modelId: settings.modelId,
    completeDetailed,
    async complete(request: ModelRequest): Promise<string> {
      return (await completeDetailed(request)).text;
    },
  };
}
