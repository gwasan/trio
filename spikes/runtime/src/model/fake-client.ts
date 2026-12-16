import { readAt, readFileSync } from "../scheduler.js";

import type { AcceptanceCheck } from "../state-machine.js";
import type { BedrockConverseClient, ConverseMessage, ConverseRequest, ConverseResponse } from "./types.js";

export class ScriptedBedrockClient implements BedrockConverseClient {
  readonly calls: ConverseRequest[] = [];

  constructor(
    private readonly respond: (request: ConverseRequest) => ConverseResponse | Promise<ConverseResponse>,
  ) {}

  async converse(request: ConverseRequest): Promise<ConverseResponse> {
    this.calls.push(JSON.parse(JSON.stringify(request)) as ConverseRequest);
    return this.respond(request);
  }
}

export function loadRecordedResponse(file: string): ConverseResponse {
  return JSON.parse(readFileSync(file, "utf8")) as ConverseResponse;
}

export class RecordedBedrockClient implements BedrockConverseClient {
  readonly calls: ConverseRequest[] = [];

  constructor(private readonly response: ConverseResponse) {}

  async converse(request: ConverseRequest): Promise<ConverseResponse> {
    this.calls.push(JSON.parse(JSON.stringify(request)) as ConverseRequest);
    return JSON.parse(JSON.stringify(this.response)) as ConverseResponse;
  }
}

function lastUserText(request: ConverseRequest): string {
  for (let index = request.messages.length - 1; index >= 0; index -= 1) {
    const message = readAt<ConverseMessage>(request.messages, index);
    if (!message || message.role !== "user") continue;
    const text = message.content
      .filter((part): part is { text: string } => "text" in part)
      .map((part) => part.text)
      .join("\n")
      .trim();
    if (text) return text;
  }
  return "";
}

let toolSequence = 0;

/**
 * Deterministic stand-in for the chief's first model call.
 * The first turn requests the write_work_item tool. The follow-up turn,
 * which carries the tool result, ends the turn. No network.
 */
export function chiefDraftResponse(request: ConverseRequest): ConverseResponse {
  const userText = lastUserText(request);
  const alreadyUsedTool = request.messages.some((message) =>
    message.content.some((part) => "toolResult" in part),
  );
  if (alreadyUsedTool) {
    return {
      stopReason: "end_turn",
      output: { message: { role: "assistant", content: [{ text: "Spec drafted." }] } },
      usage: { inputTokens: 1, outputTokens: 1 },
    };
  }
  const blob = `${request.system ?? ""}\n${userText}`;
  const team = /Team:\s*([a-z][a-z0-9-]*)/.exec(blob)?.[1] ?? "team";
  const why = userText.replace(/^Team:\s*[a-z0-9-]+\s*/i, "").trim() || "Work requested in chat";
  const checks: AcceptanceCheck[] = [
    { number: 1, says: why, test: `apps/${team}/api/tests/check-1.test.ts` },
    { number: 2, says: `The ${team} screen shows the outcome`, test: `apps/${team}/web/tests/check-2.test.ts` },
  ];
  toolSequence += 1;
  return {
    stopReason: "tool_use",
    output: {
      message: {
        role: "assistant",
        content: [
          {
            toolUse: {
              toolUseId: `tool-${toolSequence}`,
              name: "write_work_item",
              input: { why, checks },
            },
          },
        ],
      },
    },
    usage: { inputTokens: 8, outputTokens: 24 },
  };
}
