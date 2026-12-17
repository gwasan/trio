import type { ConverseBlock, ConverseRequest, ConverseResponse, ConverseToolUse } from "./types.js";

export type ReplyProblem = {
  readonly path: string;
  readonly rule: string;
};

const sentenceRule = "expected a sentence";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

export function stripReasoning(text: string): string {
  return text.replace(/<reasoning>[\s\S]*?<\/reasoning>/gi, "").replace(/<reasoning>[\s\S]*$/gi, "").trim();
}

/** gpt-oss appends a channel marker to tool names. A second pass leaves a clean name in place. */
export function normaliseToolName(name: string): string {
  const cut = name.indexOf("<|");
  const bare = (cut === -1 ? name : name.slice(0, cut)).trim();
  return bare.startsWith("functions.") ? bare.slice("functions.".length) : bare;
}

function extractJsonObject(text: string): Record<string, unknown> | undefined {
  const start = text.indexOf("{");
  if (start === -1) return undefined;
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text.charAt(index);
    if (inString) {
      if (escape) escape = false;
      else if (char === "\\") escape = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) {
        const parsed = parseJson(text.slice(start, index + 1));
        return isRecord(parsed) ? parsed : undefined;
      }
    }
  }
  return undefined;
}

function objectInput(input: unknown): Record<string, unknown> {
  if (isRecord(input)) return input;
  if (typeof input !== "string") return {};
  const visible = stripReasoning(input);
  const parsed = parseJson(visible);
  if (isRecord(parsed)) return parsed;
  return extractJsonObject(visible) ?? {};
}

function jsonContainer(text: string): boolean {
  const start = text[0];
  if (start !== "{" && start !== "[") return false;
  const parsed = parseJson(text);
  return typeof parsed === "object" && parsed !== null;
}

/** A chief reply is one sentence. `{}` and raw tool JSON are not. */
export function isSentence(text: string): boolean {
  const visible = stripReasoning(text);
  if (visible === "" || jsonContainer(visible)) return false;
  return /[A-Za-z]/.test(visible);
}

function liftToolCall(text: string): ConverseToolUse | undefined {
  if (!text.includes("<|")) return undefined;
  const named = /to=(?:functions\.)?([A-Za-z_][A-Za-z0-9_.:-]*)/.exec(text);
  const name = named?.[1];
  if (name === undefined) return undefined;
  const input = extractJsonObject(text);
  if (input === undefined) return undefined;
  return { toolUseId: "tool-1", name: normaliseToolName(name), input };
}

function textBlocks(text: string): ConverseBlock[] {
  if (text === "") return [{ text: "" }];
  const lifted = liftToolCall(text) ?? liftToolCall(stripReasoning(text));
  if (lifted !== undefined) return [{ toolUse: lifted }];
  return [{ text: stripReasoning(text) }];
}

function blocksFrom(block: unknown): ConverseBlock[] {
  if (!isRecord(block)) return [];
  const blocks: ConverseBlock[] = [];
  if (typeof block.text === "string") blocks.push(...textBlocks(block.text));
  const tool = block.toolUse;
  if (isRecord(tool) && typeof tool.name === "string" && typeof tool.toolUseId === "string") {
    blocks.push({
      toolUse: {
        toolUseId: tool.toolUseId,
        name: normaliseToolName(tool.name),
        input: objectInput(tool.input),
      },
    });
  }
  return blocks;
}

function isTool(block: ConverseBlock): block is { toolUse: ConverseToolUse } {
  return "toolUse" in block && block.toolUse.name !== "";
}

function readUsage(value: unknown): { inputTokens: number; outputTokens: number } | undefined {
  if (!isRecord(value) || typeof value.inputTokens !== "number" || typeof value.outputTokens !== "number") return undefined;
  if (!Number.isFinite(value.inputTokens) || !Number.isFinite(value.outputTokens)) return undefined;
  if (value.inputTokens < 0 || value.outputTokens < 0) return undefined;
  return { inputTokens: value.inputTokens, outputTokens: value.outputTokens };
}

/**
 * One normalisation of a provider payload at the adapter registry boundary.
 * Channel suffixes, string tool inputs, and harmony tool text become a
 * Converse tool call. A later pass of the same function does not change it.
 */
export function normaliseProviderResponse(value: unknown): ConverseResponse {
  if (!isRecord(value) || !isRecord(value.output) || !isRecord(value.output.message)) {
    throw new Error("Provider response is not a message.");
  }
  if (!Array.isArray(value.output.message.content)) throw new Error("Provider response is not a message.");
  const blocks = value.output.message.content.flatMap((block) => blocksFrom(block));
  const tools = blocks.filter(isTool);
  const text = blocks.filter((block): block is { text: string } => "text" in block);
  const content = tools.length > 0 ? [...tools, ...text.filter((block) => isSentence(block.text))] : text;
  let stopReason = typeof value.stopReason === "string" && value.stopReason !== "" ? value.stopReason : "end_turn";
  if (tools.length > 0) stopReason = "tool_use";
  else if (stopReason === "tool_use") stopReason = "end_turn";
  const usage = readUsage(value.usage);
  return {
    stopReason,
    output: { message: { role: "assistant", content } },
    ...(usage === undefined ? {} : { usage }),
    ...(typeof value.cost === "number" && Number.isFinite(value.cost) ? { cost: value.cost } : {}),
  };
}

/** Paths a caller can show the model. The invalid text is not copied. */
export function replyProblems(response: ConverseResponse): ReplyProblem[] {
  const content = response.output.message.content;
  if (content.some((block) => isTool(block))) return [];
  if (content.length === 0) return [{ path: "output.message.content", rule: sentenceRule }];
  const problems: ReplyProblem[] = [];
  content.forEach((block, index) => {
    if (!("text" in block) || !isSentence(block.text)) {
      const path = "text" in block ? `output.message.content[${index}].text` : `output.message.content[${index}]`;
      problems.push({ path, rule: sentenceRule });
    }
  });
  return problems;
}

export function feedbackRequest(
  request: Omit<ConverseRequest, "modelId" | "region">,
  response: ConverseResponse,
  problems: readonly ReplyProblem[],
): Omit<ConverseRequest, "modelId" | "region"> {
  const lines = problems.map((problem) => `${problem.path}: ${problem.rule}`);
  return {
    ...request,
    messages: [
      ...request.messages,
      { role: "assistant", content: response.output.message.content.map((block) => ({ ...block })) },
      {
        role: "user",
        content: [{ text: `Fix: ${lines.join(" ")} Reply with one plain-English sentence.` }],
      },
    ],
  };
}
