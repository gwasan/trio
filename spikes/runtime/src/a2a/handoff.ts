import { InMemoryRunner, RemoteA2AAgent, type Event } from "@google/adk";

import { traceHandoff } from "../telemetry.js";

function eventText(event: Event): string {
  const parts = event.content?.parts ?? [];
  return parts
    .map((part) => (typeof part.text === "string" ? part.text : ""))
    .filter((text) => text.length > 0)
    .join("\n");
}

/**
 * Hands a JSON task to a remote agent over the A2A protocol using ADK's
 * RemoteA2AAgent. The card URL is fetched from the remote server.
 */
export async function handOff(options: { name: string; cardUrl: string; task: unknown }): Promise<string> {
  return traceHandoff(options.name, () => deliver(options));
}

async function deliver(options: { name: string; cardUrl: string; task: unknown }): Promise<string> {
  const agent = new RemoteA2AAgent({
    name: options.name,
    description: `${options.name} contract stub`,
    agentCard: options.cardUrl,
  });
  const runner = new InMemoryRunner({ agent, appName: `handoff-${options.name}` });
  const texts: string[] = [];
  const errors: string[] = [];
  for await (const event of runner.runEphemeral({
    userId: "chief-of-staff",
    newMessage: { role: "user", parts: [{ text: JSON.stringify(options.task) }] },
  })) {
    if (event.errorMessage) errors.push(event.errorMessage);
    const text = eventText(event);
    if (text) texts.push(text);
  }
  const body = texts.join("\n").trim();
  if (!body) {
    throw new Error(errors.join("\n") || `A2A handoff to ${options.name} returned no result`);
  }
  if (errors.length > 0 && !body.includes("{")) {
    throw new Error(errors.join("\n"));
  }
  return body;
}

export function parseResult<T>(text: string): T {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end < start) {
    throw new Error(`A2A response did not contain JSON: ${text}`);
  }
  return JSON.parse(text.slice(start, end + 1)) as T;
}
