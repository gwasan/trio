import { CATALOG_ID, MESSAGE_VERSION, SURFACE_ID } from "./protocol.ts";
import type { ComponentCatalog } from "./catalog.ts";

export type ModelPrompt = {
  readonly catalog: ComponentCatalog;
  readonly text: string;
  readonly callTool: (name: string) => Promise<unknown>;
};

export type ModelClient = {
  compose(prompt: ModelPrompt): Promise<unknown>;
};

const keyName = /^[A-Z][A-Z0-9_]{0,63}$/;

export function liveModel(): ModelClient | undefined {
  const key = modelKey();
  const base = process.env.TRIO_BASE_URL;
  if (key === undefined || base === undefined || base === "") return undefined;
  return {
    compose(prompt) {
      return composeLive(base, key, prompt);
    },
  };
}

function modelKey(): string | undefined {
  const named = process.env.TRIO_API_KEY_ENV;
  if (named !== undefined && keyName.test(named)) {
    const value = process.env[named];
    if (value !== undefined && value !== "") return value;
  }
  const direct = process.env.TRIO_API_KEY;
  if (direct !== undefined && direct !== "") return direct;
  return undefined;
}

async function composeLive(base: string, key: string, prompt: ModelPrompt): Promise<unknown> {
  const endpoint = base.endsWith("/") ? `${base}chat/completions` : `${base}/chat/completions`;
  const messages: Record<string, unknown>[] = [
    { role: "system", content: instructions(prompt.catalog) },
    { role: "user", content: prompt.text },
  ];
  try {
    for (let step = 0; step < 4; step += 1) {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
        body: JSON.stringify({
          model: process.env.TRIO_MODEL ?? "default",
          temperature: 0,
          messages,
          tools: prompt.catalog.tools.map((tool) => ({
            type: "function",
            function: {
              name: tool.name,
              description: tool.description,
              parameters: { type: "object", additionalProperties: false, properties: {} },
            },
          })),
        }),
      });
      if (!response.ok) return undefined;
      const body = (await response.json()) as {
        choices?: { message?: { content?: unknown; tool_calls?: { id?: string; function?: { name?: string } }[] } }[];
      };
      const message = body.choices?.[0]?.message;
      if (message === undefined) return undefined;
      const calls = message.tool_calls;
      if (calls !== undefined && calls.length > 0) {
        messages.push(message);
        for (const call of calls) {
          const name = call.function?.name ?? "";
          const result = await prompt.callTool(name);
          messages.push({ role: "tool", tool_call_id: call.id ?? name, content: JSON.stringify(result) });
        }
        continue;
      }
      return parseMessages(message.content);
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function parseMessages(content: unknown): unknown {
  if (typeof content !== "string") return undefined;
  const trimmed = content.trim().replace(/^```json\s*/i, "").replace(/```$/, "");
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (Array.isArray(parsed)) return parsed;
    if (typeof parsed === "object" && parsed !== null && "messages" in parsed) {
      const messages = (parsed as { messages?: unknown }).messages;
      return Array.isArray(messages) ? messages : undefined;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function instructions(catalog: ComponentCatalog): string {
  const components = catalog.components
    .map((component) => `${component.id} (${component.kind}): ${component.description} Required: ${component.required.join(", ") || "none"}.`)
    .join("\n");
  const tools = catalog.tools.map((tool) => `${tool.name}: ${tool.description}`).join("\n");
  return [
    "Compose one graphical answer from the catalog. Call a data tool, then return JSON only.",
    `The JSON is {"messages":[createSurface, updateComponents, updateDataModel]}.`,
    `version is ${MESSAGE_VERSION}. surfaceId is ${SURFACE_ID}. catalogId is ${CATALOG_ID}.`,
    "updateComponents.components is a list. One component has id root. Props are JSON values, never HTML or JavaScript.",
    "Use only component ids from this catalog. If none fit, use plain text plus the nearest safe component.",
    "Components:",
    components,
    "Tools:",
    tools,
  ].join("\n");
}
