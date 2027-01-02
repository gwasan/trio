import type { ModelProvider, ToolConversationRequest, ToolConversationResponse } from "../../model-provider/src/index.ts";

export type ToolCallingProvider = ModelProvider & {
  converseTools(request: ToolConversationRequest): Promise<ToolConversationResponse>;
};

export type GateEvaluation = {
  readonly ok: boolean;
  readonly output: string;
  readonly stop?: boolean;
  readonly feedback?: boolean;
};

export type BuilderRunInput = {
  readonly worktree: string;
  readonly system: string;
  readonly brief: string;
  readonly converse: (request: ToolConversationRequest) => Promise<ToolConversationResponse>;
  readonly evaluateGates: (attempt: number) => Promise<GateEvaluation>;
  readonly maxToolTurns?: number;
  readonly maxGateAttempts?: number;
};

export type BuilderRunResult = {
  readonly ok: boolean;
  readonly attempts: number;
  readonly notes: readonly string[];
  readonly lastFailure: string;
  readonly toolTurns: number;
};

export type BuilderDriver = {
  readonly id: string;
  run(input: BuilderRunInput): Promise<BuilderRunResult>;
};

export function supportsToolCalling(provider: ModelProvider): provider is ToolCallingProvider {
  return typeof provider.converseTools === "function";
}

export const DEFAULT_BUILDER_DRIVER = "tool-loop";

export function requestedBuilderDriver(env: NodeJS.ProcessEnv = process.env): string {
  const named = (env.TRIO_BUILDER_DRIVER ?? "").trim();
  return named === "" ? DEFAULT_BUILDER_DRIVER : named;
}
