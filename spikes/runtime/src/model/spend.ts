import type { ModelPrice } from "../config.js";
import { readAt } from "../scheduler.js";
import type { BedrockConverseClient, ConverseRequest, ConverseResponse } from "./types.js";

export class SpendCapError extends Error {
  readonly spentUsd: number;
  readonly capUsd: number;

  constructor(spentUsd: number, capUsd: number) {
    super(`Spend cap exceeded: $${spentUsd.toFixed(4)} is above $${capUsd.toFixed(4)}`);
    this.name = "SpendCapError";
    this.spentUsd = spentUsd;
    this.capUsd = capUsd;
  }
}

export function isSpendCapError(error: unknown): error is SpendCapError {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current; depth += 1) {
    if (current instanceof SpendCapError) return true;
    if (current instanceof Error && current.name === "SpendCapError") return true;
    current = current instanceof Error ? current.cause : undefined;
  }
  return false;
}

/** A model has no configured price. Another call of that model would be unmetered too. */
export class UnmeteredCallError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnmeteredCallError";
  }
}

export function isUnmeteredCallError(error: unknown): error is UnmeteredCallError {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current; depth += 1) {
    if (current instanceof UnmeteredCallError) return true;
    if (current instanceof Error && current.name === "UnmeteredCallError") return true;
    current = current instanceof Error ? current.cause : undefined;
  }
  return false;
}

export interface SpendAttempt {
  readonly workItem: string;
  readonly provider: string;
  readonly model: string;
  readonly outcome: "ok" | "failed" | "capped";
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly costUsd: number;
}

/**
 * One ledger row per attempt, plus a running US$ total. Bedrock usage comes
 * from the wrapped client. OpenHands usage is added from base_state.json.
 * A reply with no usage is a failed attempt at zero cost.
 */
export class SpendMeter implements BedrockConverseClient {
  private usd = 0;
  private workItem = "";
  private readonly attempts: SpendAttempt[] = [];

  constructor(
    private readonly inner: BedrockConverseClient,
    private readonly prices: Readonly<Record<string, ModelPrice>>,
    private readonly capUsd: number,
  ) {}

  spentUsd(): number {
    return this.usd;
  }

  setWorkItem(workItem: string): void {
    this.workItem = workItem;
  }

  attemptsFor(workItem: string): readonly SpendAttempt[] {
    return this.attempts.filter((entry) => entry.workItem === workItem);
  }

  add(model: string, inputTokens: number, outputTokens: number, provider = ""): void {
    if (!Number.isFinite(inputTokens) || !Number.isFinite(outputTokens) || inputTokens < 0 || outputTokens < 0) {
      throw new Error(`Token counts for ${model} must be non-negative numbers`);
    }
    const price = readAt<ModelPrice>(this.prices, model);
    if (!price) {
      this.record({ provider, model, outcome: "failed", costUsd: 0, inputTokens, outputTokens });
      throw new UnmeteredCallError(`No configured price for ${model}`);
    }
    const costUsd = (inputTokens * price.inputPerMillion + outputTokens * price.outputPerMillion) / 1_000_000;
    this.usd += costUsd;
    const outcome = this.usd > this.capUsd ? "capped" : "ok";
    this.record({ provider, model, outcome, costUsd, inputTokens, outputTokens });
    if (outcome === "capped") throw new SpendCapError(this.usd, this.capUsd);
  }

  async converse(request: ConverseRequest): Promise<ConverseResponse> {
    if (this.usd > this.capUsd) throw new SpendCapError(this.usd, this.capUsd);
    const provider = request.provider ?? "";
    let response: ConverseResponse;
    try {
      response = await this.inner.converse(request);
    } catch (error) {
      this.record({ provider, model: request.modelId, outcome: "failed", costUsd: 0 });
      throw error;
    }
    const usage = response.usage;
    if (!usage) {
      this.record({ provider, model: request.modelId, outcome: "failed", costUsd: 0 });
      throw new Error(`Provider response for ${request.modelId} has no usage block. Spend cannot be counted.`);
    }
    this.add(request.modelId, usage.inputTokens, usage.outputTokens, provider);
    return response;
  }

  private record(entry: {
    provider: string;
    model: string;
    outcome: SpendAttempt["outcome"];
    costUsd: number;
    inputTokens?: number;
    outputTokens?: number;
  }): void {
    const row: SpendAttempt = {
      workItem: this.workItem,
      provider: entry.provider,
      model: entry.model,
      outcome: entry.outcome,
      costUsd: entry.costUsd,
      ...(entry.inputTokens !== undefined ? { inputTokens: entry.inputTokens } : {}),
      ...(entry.outputTokens !== undefined ? { outputTokens: entry.outputTokens } : {}),
    };
    this.attempts.push(row);
  }
}

export function usageFromOpenHandsState(state: unknown): { inputTokens: number; outputTokens: number } {
  if (typeof state !== "object" || state === null || !("stats" in state)) {
    return { inputTokens: 0, outputTokens: 0 };
  }
  const stats = state.stats;
  if (typeof stats !== "object" || stats === null || !("usage_to_metrics" in stats)) {
    return { inputTokens: 0, outputTokens: 0 };
  }
  const metrics = stats.usage_to_metrics;
  if (typeof metrics !== "object" || metrics === null) return { inputTokens: 0, outputTokens: 0 };
  let inputTokens = 0;
  let outputTokens = 0;
  for (const entry of Object.values(metrics)) {
    if (typeof entry !== "object" || entry === null || !("token_usages" in entry)) continue;
    const usages = entry.token_usages;
    if (!Array.isArray(usages)) continue;
    for (const usage of usages) {
      if (typeof usage !== "object" || usage === null) continue;
      const prompt = "prompt_tokens" in usage ? usage.prompt_tokens : 0;
      const completion = "completion_tokens" in usage ? usage.completion_tokens : 0;
      if (typeof prompt === "number") inputTokens += prompt;
      if (typeof completion === "number") outputTokens += completion;
    }
  }
  return { inputTokens, outputTokens };
}
