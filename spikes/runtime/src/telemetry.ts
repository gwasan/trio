import { SpanStatusCode, trace } from "@opentelemetry/api";

import type { ConverseResponse } from "./model/types.js";
import { envValue } from "./scheduler.js";

const tracer = trace.getTracer("trio", "0.0.1");

let started = false;

function finiteCost(cost: number | undefined): number {
  return typeof cost === "number" && Number.isFinite(cost) ? cost : 0;
}

/**
 * Records one provider call. The adapter registry is not on main yet, so
 * ModelAdapter.converse is the provider call this span wraps.
 */
export async function traceProviderCall(
  provider: string,
  model: string,
  call: () => Promise<ConverseResponse>,
): Promise<ConverseResponse> {
  return tracer.startActiveSpan("model.call", async (span) => {
    span.setAttribute("provider", provider);
    span.setAttribute("model", model);
    try {
      const response = await call();
      span.setAttribute("tokens.in", response.usage?.inputTokens ?? 0);
      span.setAttribute("tokens.out", response.usage?.outputTokens ?? 0);
      span.setAttribute("cost", finiteCost(response.cost));
      span.setStatus({ code: SpanStatusCode.OK });
      return response;
    } catch (error) {
      // Fixed text. The provider error can carry an API key and the prompt, and a truncated copy of that text can still export either one.
      span.setStatus({ code: SpanStatusCode.ERROR, message: "model call failed" });
      throw error;
    } finally {
      span.end();
    }
  });
}

export async function traceHandoff(agent: string, call: () => Promise<string>): Promise<string> {
  return tracer.startActiveSpan("agent.handoff", async (span) => {
    span.setAttribute("agent", agent);
    try {
      const body = await call();
      span.setStatus({ code: SpanStatusCode.OK });
      return body;
    } catch (error) {
      span.setStatus({ code: SpanStatusCode.ERROR, message: "handoff failed" });
      throw error;
    } finally {
      span.end();
    }
  });
}

/**
 * Starts an OTLP trace exporter only when OTEL_EXPORTER_OTLP_ENDPOINT is set.
 * With the variable unset, this returns without registering a provider.
 */
export async function startTelemetry(): Promise<boolean> {
  const endpoint = envValue("OTEL_EXPORTER_OTLP_ENDPOINT");
  if (endpoint === undefined) return false;
  if (started) return true;
  const sdk = await import("@opentelemetry/sdk-trace");
  const otlp = await import("@opentelemetry/exporter-trace-otlp-http");
  const provider = new sdk.TracerProvider({
    spanProcessors: [new sdk.BatchSpanProcessor({ exporter: new otlp.OTLPTraceExporter() })],
  });
  started = trace.setGlobalTracerProvider(provider);
  return started;
}
