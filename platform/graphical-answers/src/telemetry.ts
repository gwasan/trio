import { SpanStatusCode, trace } from "@opentelemetry/api";

export const GRAPHICAL_FAILURE = "The graphical view could not be built.";

/** Records a failed graphical answer. The attribute is the outcome, not the prompt. */
export function recordGraphicalFailure(): void {
  const span = trace.getTracer("trio-graphical").startSpan("graphical.answer");
  span.setAttribute("graphical.outcome", "failed");
  span.setStatus({ code: SpanStatusCode.ERROR, message: GRAPHICAL_FAILURE });
  span.end();
}
