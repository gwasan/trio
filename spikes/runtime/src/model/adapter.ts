import type { AgentSettings, ModelRef } from "../config.js";
import { readAt } from "../scheduler.js";
import { traceProviderCall } from "../telemetry.js";
import { feedbackRequest, replyProblems } from "./reply.js";
import { isSpendCapError } from "./spend.js";
import type { BedrockConverseClient, ConverseRequest, ConverseResponse } from "./types.js";

const invalidRetries = 2;

export class ModelCallError extends Error {
  readonly attempts: number;

  constructor(attempts: number, cause: unknown) {
    super(`Model call failed after ${attempts} attempts`);
    this.name = "ModelCallError";
    this.attempts = attempts;
    this.cause = cause;
  }
}

export function isModelCallError(error: unknown): error is ModelCallError {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current; depth += 1) {
    if (current instanceof ModelCallError) return true;
    if (current instanceof Error && (current.name === "ModelCallError" || current.message.includes("Model call failed"))) {
      return true;
    }
    current = current instanceof Error ? current.cause : undefined;
  }
  return false;
}

/**
 * Reads one agent's ladder. The next rung is used only after noteCheckFailed,
 * which the runtime calls when a gate or tester check fails. A transport
 * error does not change the rung.
 */
export class ModelAdapter {
  private failureCount: number;

  constructor(
    private readonly client: BedrockConverseClient,
    private readonly settings: AgentSettings,
    private readonly region: string,
    failureCount = 0,
  ) {
    if (settings.modelLadder.length === 0) {
      throw new Error("Model ladder is empty");
    }
    if (!/^[a-z]{2}(-[a-z0-9]+)+$/.test(region)) {
      throw new Error(`region must look like ap-southeast-2 (got ${region})`);
    }
    if (!Number.isInteger(failureCount) || failureCount < 0) {
      throw new Error("Failure count must be a non-negative integer");
    }
    this.failureCount = failureCount;
  }

  get rung(): number {
    return Math.min(
      Math.floor(this.failureCount / this.settings.stepUpAfterFailures),
      this.settings.modelLadder.length - 1,
    );
  }

  private currentRung(): ModelRef {
    const current = readAt<ModelRef>(this.settings.modelLadder, this.rung);
    return current ?? this.settings.modelLadder[0]!;
  }

  currentModelId(): string {
    return this.currentRung().name;
  }

  currentProvider(): string {
    const current = readAt<ModelRef>(this.settings.modelLadder, this.rung);
    return current?.provider ?? this.settings.modelLadder[0]!.provider;
  }

  noteCheckFailed(): void {
    this.failureCount += 1;
  }

  noteCheckPassed(): void {
    // A pass does not move the ladder down or up.
  }

  private modelAt(offset: number): ModelRef {
    const index = Math.min(Math.max(this.rung + offset, 0), this.settings.modelLadder.length - 1);
    return readAt<ModelRef>(this.settings.modelLadder, index) ?? this.settings.modelLadder[0]!;
  }

  async converse(input: Omit<ConverseRequest, "modelId" | "region">, rungOffset = 0): Promise<ConverseResponse> {
    const current = this.modelAt(rungOffset);
    const model = current.name;
    const provider = current.provider;
    return traceProviderCall(provider, model, () =>
      this.client.converse({
        ...input,
        modelId: model,
        provider,
        region: this.region,
        maxTokens: current.maxTokens ?? input.maxTokens ?? this.settings.maxTokens,
      }),
    );
  }

  /**
   * Outside failures (the model call itself) retry up to 3 times with
   * growing waits. They do not step the ladder and they do not raise a limit.
   */
  async converseReliably(
    input: Omit<ConverseRequest, "modelId" | "region">,
    sleep: (ms: number) => Promise<void>,
    rungOffset = 0,
  ): Promise<ConverseResponse> {
    let delay = 100;
    let lastError: unknown;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        return await this.converse(input, rungOffset);
      } catch (error) {
        if (isSpendCapError(error)) throw error;
        lastError = error;
        if (attempt === 3) break;
        await sleep(delay);
        delay *= 2;
      }
    }
    throw new ModelCallError(3, lastError);
  }

  /**
   * A final answer has to be a sentence. `{}` and raw tool JSON are refused.
   * The same rung is tried at most twice more, with the failing path and no
   * copy of the payload, then the next ladder rung. Each provider response
   * goes through the wrapped client, so the spend meter records it.
   * The ladder position for later turns stays where noteCheckFailed left it.
   */
  async answer(
    input: Omit<ConverseRequest, "modelId" | "region">,
    sleep: (ms: number) => Promise<void> = async () => undefined,
  ): Promise<ConverseResponse> {
    const start = this.rung;
    let attempts = 0;
    for (let index = start; index < this.settings.modelLadder.length; index += 1) {
      let request = input;
      for (let retry = 0; retry <= invalidRetries; retry += 1) {
        const response = await this.converseReliably(request, sleep, index - start);
        attempts += 1;
        const problems = replyProblems(response);
        if (problems.length === 0) return response;
        if (retry === invalidRetries) break;
        request = feedbackRequest(input, response, problems);
      }
    }
    throw new ModelCallError(attempts, new Error("invalid reply"));
  }
}
