import type { ProviderConfig } from "../config.js";
import { envValue } from "../scheduler.js";
import type { ConverseRequest, ConverseResponse } from "./types.js";

export interface ModelCall {
  converse(request: ConverseRequest): Promise<ConverseResponse>;
}

/**
 * Resolved api key and env-referenced header values. Literal header values stay.
 * Empty values are omitted so redaction cannot blank the whole message.
 */
export function configuredSecrets(settings: Pick<ProviderConfig, "apiKey" | "headers">): string[] {
  const secrets: string[] = [];
  if (settings.apiKey !== undefined) {
    const apiKey = settings.apiKey.startsWith("env:") ? envValue(settings.apiKey.slice("env:".length)) : settings.apiKey;
    if (apiKey) secrets.push(apiKey);
  }
  for (const value of Object.values(settings.headers)) {
    if (!value.startsWith("env:")) continue;
    const resolved = envValue(value.slice("env:".length));
    if (resolved) secrets.push(resolved);
  }
  return secrets;
}

/** Replaces each secret with `[redacted]`. Longer secrets are replaced first. */
export function redactText(text: string, secrets: readonly string[]): string {
  const needles = secrets.filter((secret) => secret.length > 0).sort((left, right) => right.length - left.length);
  let redacted = text;
  for (const secret of needles) {
    if (!redacted.includes(secret)) continue;
    redacted = redacted.split(secret).join("[redacted]");
  }
  return redacted;
}

function mentions(error: unknown, secrets: readonly string[]): boolean {
  if (typeof error === "string") return redactText(error, secrets) !== error;
  if (!(error instanceof Error)) return redactText(String(error), secrets) !== String(error);
  if (redactText(error.message, secrets) !== error.message) return true;
  if (error.stack && redactText(error.stack, secrets) !== error.stack) return true;
  return error.cause !== undefined && mentions(error.cause, secrets);
}

/**
 * One redaction step for every adapter, including a module loaded from config.
 * An error that does not contain a configured secret is returned unchanged.
 */
export function redactThrown(error: unknown, secrets: readonly string[]): unknown {
  const needles = secrets.filter((secret) => secret.length > 0);
  if (needles.length === 0 || !mentions(error, needles)) return error;
  if (error instanceof Error) {
    const redacted = new Error(redactText(error.message, needles));
    redacted.name = error.name;
    if (error.stack) redacted.stack = redactText(error.stack, needles);
    if (error.cause !== undefined) redacted.cause = redactThrown(error.cause, needles);
    return redacted;
  }
  return new Error(redactText(String(error), needles));
}

/** Wraps any adapter so a thrown error cannot carry a configured secret. */
export function guardProvider(inner: ModelCall, settings: Pick<ProviderConfig, "apiKey" | "headers">): ModelCall {
  return {
    async converse(request: ConverseRequest): Promise<ConverseResponse> {
      try {
        return await inner.converse(request);
      } catch (error) {
        throw redactThrown(error, configuredSecrets(settings));
      }
    },
  };
}
