import { DEFAULT_MODEL_RETRY, type AgentSettings, type ModelRef, type ModelRetryPolicy } from "../config.js";
import { readAt } from "../scheduler.js";
import { traceProviderCall } from "../telemetry.js";
import { isBedrockCredentialsError } from "./aws-client.js";
import { feedbackRequest, replyProblems } from "./reply.js";
import { isSpendCapError, isUnmeteredCallError } from "./spend.js";
import type { BedrockConverseClient, ConverseRequest, ConverseResponse } from "./types.js";

const invalidRetries = 2;

/** A provider failure the caller can read. A secret-shaped line stays off the message. */
function providerDetail(cause: unknown): string {
  if (!(cause instanceof Error)) return "";
  const line = cause.message.split("\n")[0] ?? "";
  if (line === "" || /sk-|ghp_|github_pat_|AKIA|BEGIN |password|secret:\/\//i.test(line)) return "";
  return line;
}

export interface ModelAttempt {
  provider: string;
  model: string;
  attempts: number;
}

export class ModelCallError extends Error {
  readonly attempts: number;
  readonly tried: readonly ModelAttempt[];

  constructor(tried: readonly ModelAttempt[], cause: unknown) {
    const attempts = tried.reduce((total, entry) => total + entry.attempts, 0);
    const named = tried
      .map((entry) => `${entry.provider} ${entry.model} (${entry.attempts} ${entry.attempts === 1 ? "attempt" : "attempts"})`)
      .join(", ");
    const causeText = providerDetail(cause);
    super(`Model call failed after ${attempts} attempts. Providers tried: ${named}.${causeText === "" ? "" : ` ${causeText}`}`);
    this.name = "ModelCallError";
    this.attempts = attempts;
    this.tried = tried;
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
    private readonly policy: ModelRetryPolicy = DEFAULT_MODEL_RETRY,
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
    if (!Number.isInteger(policy.attempts) || policy.attempts < 1 || policy.attempts > 10) {
      throw new Error("model_retry.attempts must be an integer from 1 to 10");
    }
    if (!Number.isInteger(policy.backoffMs) || policy.backoffMs < 0) {
      throw new Error("model_retry.backoff_ms must be a non-negative integer");
    }
    if (policy.onOutage !== "stay" && policy.onOutage !== "next_rung") {
      throw new Error("model_retry.on_outage must be stay or next_rung");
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

  async converse(input: Omit<ConverseRequest, "modelId" | "region">): Promise<ConverseResponse> {
    return this.callRung(this.currentRung(), input);
  }

  private callRung(current: ModelRef, input: Omit<ConverseRequest, "modelId" | "region">): Promise<ConverseResponse> {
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
   * The rungs one reliable call may use, in order: the current rung, then
   * (when the policy says next_rung) the rest of the ladder, then the agent's
   * fallback rungs. A rung listed twice is tried once.
   */
  private candidates(): ModelRef[] {
    const ladder = this.settings.modelLadder;
    const ordered = [
      this.currentRung(),
      ...(this.policy.onOutage === "next_rung" ? ladder.slice(this.rung + 1) : []),
      ...(this.settings.fallback ?? []),
    ];
    return ordered.filter(
      (rung, index) => ordered.findIndex((other) => other.provider === rung.provider && other.name === rung.name) === index,
    );
  }

  /**
   * One rung, as often as the policy says, with growing waits. A spend cap or
   * a model with no configured price stops the call. Any other failure,
   * including a reply with no usage block, is retried.
   */
  private async obtain(
    rung: ModelRef,
    input: Omit<ConverseRequest, "modelId" | "region">,
    sleep: (ms: number) => Promise<void>,
  ): Promise<ConverseResponse> {
    let delay = this.policy.backoffMs;
    let lastError: unknown;
    for (let attempt = 1; attempt <= this.policy.attempts; attempt += 1) {
      try {
        return await this.callRung(rung, input);
      } catch (error) {
        if (isSpendCapError(error) || isUnmeteredCallError(error) || isBedrockCredentialsError(error)) throw error;
        lastError = error;
        if (attempt < this.policy.attempts) {
          await sleep(delay);
          delay *= 2;
        }
      }
    }
    throw lastError instanceof Error ? lastError : new Error("Model call failed");
  }

  /**
   * Outside failures (the model call itself) retry on one rung, with growing
   * waits, as often as the policy says. Then the next candidate is tried.
   * They do not step the ladder and they do not raise a limit. A reply with
   * no usage block is one of those failures: it is recorded at zero cost and
   * the next attempt still runs. A spend cap, or a model with no configured
   * price, stops the call: no further provider is tried. Every attempt goes
   * through the same client, so the spend meter sees each one.
   */
  async converseReliably(
    input: Omit<ConverseRequest, "modelId" | "region">,
    sleep: (ms: number) => Promise<void>,
  ): Promise<ConverseResponse> {
    const tried: ModelAttempt[] = [];
    let lastError: unknown;
    for (const rung of this.candidates()) {
      try {
        return await this.obtain(rung, input, sleep);
      } catch (error) {
        if (isSpendCapError(error) || isUnmeteredCallError(error) || isBedrockCredentialsError(error)) throw error;
        lastError = error;
        tried.push({ provider: rung.provider, model: rung.name, attempts: this.policy.attempts });
      }
    }
    throw new ModelCallError(tried, lastError);
  }

  /**
   * A final answer has to be a sentence. `{}` and raw tool JSON are refused.
   * The same rung is tried at most twice more, with the failing path and no
   * copy of the payload, then the next ladder rung. A transport failure,
   * including a reply with no usage, still follows the outage policy onto the
   * later rungs or the fallback. Each provider response goes through the
   * wrapped client, so the spend meter records it. The ladder position for
   * later turns stays where noteCheckFailed left it.
   */
  async answer(
    input: Omit<ConverseRequest, "modelId" | "region">,
    sleep: (ms: number) => Promise<void> = async () => undefined,
  ): Promise<ConverseResponse> {
    const tried: ModelAttempt[] = [];
    const ladder = this.settings.modelLadder;
    for (let index = this.rung; index < ladder.length; index += 1) {
      const rung = readAt<ModelRef>(ladder, index) ?? ladder[0]!;
      const result = await this.acceptOrRetry(rung, input, sleep);
      if (result.response) return result.response;
      tried.push({ provider: rung.provider, model: rung.name, attempts: result.attempts });
      if (result.outage) return this.answerRest(rung, input, sleep, tried, result.error);
    }
    throw new ModelCallError(tried, new Error("invalid reply"));
  }

  private async acceptOrRetry(
    rung: ModelRef,
    input: Omit<ConverseRequest, "modelId" | "region">,
    sleep: (ms: number) => Promise<void>,
  ): Promise<{ response?: ConverseResponse; attempts: number; outage: boolean; error?: unknown }> {
    let request = input;
    let responses = 0;
    for (let retry = 0; retry <= invalidRetries; retry += 1) {
      try {
        const response = await this.obtain(rung, request, sleep);
        responses += 1;
        const problems = replyProblems(response);
        if (problems.length === 0) return { response, attempts: responses, outage: false };
        if (retry === invalidRetries) return { attempts: responses, outage: false };
        request = feedbackRequest(input, response, problems);
      } catch (error) {
        if (isSpendCapError(error) || isUnmeteredCallError(error) || isBedrockCredentialsError(error)) throw error;
        return { attempts: this.policy.attempts, outage: true, error };
      }
    }
    return { attempts: responses, outage: false };
  }

  private async answerRest(
    failed: ModelRef,
    input: Omit<ConverseRequest, "modelId" | "region">,
    sleep: (ms: number) => Promise<void>,
    tried: ModelAttempt[],
    cause?: unknown,
  ): Promise<ConverseResponse> {
    const rest = this.candidates().filter(
      (candidate) => candidate.provider !== failed.provider || candidate.name !== failed.name,
    );
    let lastError: unknown = cause ?? new Error("model outage");
    for (const rung of rest) {
      const result = await this.acceptOrRetry(rung, input, sleep);
      if (result.response) return result.response;
      tried.push({ provider: rung.provider, model: rung.name, attempts: result.attempts });
      if (result.outage && result.error !== undefined) lastError = result.error;
    }
    throw new ModelCallError(tried, lastError);
  }
}
