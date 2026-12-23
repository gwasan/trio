function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stripReasoningTags(text: string): string {
  return text.replace(/<reasoning>[\s\S]*?<\/reasoning>/gi, "").replace(/<reasoning>[\s\S]*$/gi, "");
}

export function visibleReplyText(parsed: unknown): string {
  if (!isRecord(parsed) || !isRecord(parsed.output) || !isRecord(parsed.output.message)) return "";
  const content = parsed.output.message.content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (isRecord(part) && typeof part.text === "string" ? stripReasoningTags(part.text) : ""))
    .join("")
    .trim();
}

export function openAiReplyText(parsed: unknown): string {
  if (!isRecord(parsed) || !Array.isArray(parsed.choices) || parsed.choices.length === 0) return "";
  const first = parsed.choices[0];
  if (!isRecord(first) || !isRecord(first.message)) return "";
  const content = first.message.content;
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (isRecord(part) && typeof part.text === "string" ? part.text : ""))
    .join("")
    .trim();
}
