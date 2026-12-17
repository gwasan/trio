import { FunctionTool, InMemoryRunner, LlmAgent, isFinalResponse, type BaseLlm } from "@google/adk";
import { z } from "zod";

import type { MemoryFact, TeamMemory } from "./memory.ts";

export interface SpecDraft {
  why: string;
  checks: AcceptanceCheck[];
}

export interface AcceptanceCheck {
  number: number;
  says: string;
  test: string;
}

export interface DraftBox {
  drafts: SpecDraft[];
}

const testPathExample = "apps/<team>/api/tests/<name>.test.ts";

const checkSchema = z.object({
  number: z.number().int().describe("Acceptance check number, starting at 1."),
  says: z.string().describe("What the check says, in plain language."),
  test: z
    .string()
    .describe(
      `TypeScript test path ending in .test.ts, for example ${testPathExample}. A .py path is rejected, and a missing path is rejected.`,
    ),
});

/**
 * The chief of staff is a Google ADK LlmAgent. The model and the memory
 * store are supplied by the caller. Tools stay bound to one team.
 */
export function createAdkChief(options: {
  team: string;
  model: BaseLlm;
  memory: TeamMemory;
  drafts: DraftBox;
  request?: string;
  validate?: (checks: AcceptanceCheck[]) => void;
  lost?: (request: string, checks: AcceptanceCheck[]) => string[];
}): LlmAgent {
  const { team, memory, drafts } = options;
  const writeWorkItem = new FunctionTool({
    name: "write_work_item",
    description: `Writes the work item spec and its acceptance checks for this team only. Every check includes a TypeScript test path ending in .test.ts, for example ${testPathExample}.`,
    parameters: z.object({
      why: z.string().describe("Why this work is needed."),
      checks: z
        .array(checkSchema)
        .min(1)
        .describe(
          `Acceptance checks. Every check includes a TypeScript test path ending in .test.ts, for example ${testPathExample}.`,
        ),
    }),
    execute: async ({ why, checks }) => {
      const parsed: AcceptanceCheck[] = checks.map((check) => ({
        number: check.number,
        says: check.says,
        test: check.test,
      }));
      options.validate?.(parsed);
      const lost = options.request !== undefined && options.lost !== undefined ? options.lost(options.request, parsed) : [];
      if (lost.length > 0) {
        throw new Error(
          `Fix: the draft lost or renamed ${lost.join(", ")}. Keep the request's exact names and limits, and map each one to an acceptance check.`,
        );
      }
      drafts.drafts.push({ why, checks: parsed });
      const fact: MemoryFact = await memory.remember(team, why);
      return { status: "written", memoryId: fact.id, checks: parsed.length };
    },
  });
  const recallMemory = new FunctionTool({
    name: "recall_memory",
    description: "Recalls this team's memory. It cannot read another team.",
    parameters: z.object({
      query: z.string().describe("Words to look for in this team's memory."),
    }),
    execute: async ({ query }) => {
      const facts = await memory.recall(team, query);
      return { facts };
    },
  });
  return new LlmAgent({
    name: "chief_of_staff",
    description: `Chief of staff for the ${team} team. Drafts a work item spec with acceptance checks.`,
    model: options.model,
    instruction: `You are the chief of staff for one team. Team: ${team}. When a request arrives, call write_work_item with acceptance checks. Each check needs plain-language text and a TypeScript test path ending in .test.ts, for example apps/${team}/api/tests/<name>.test.ts. A path that does not end in .test.ts, including a .py path or a missing path, is rejected. Use recall_memory for this team only. Do not change code. After the tools finish, reply with one plain-English sentence. Do not reply with JSON or an empty object.`,
    tools: [writeWorkItem, recallMemory],
    disallowTransferToParent: true,
    disallowTransferToPeers: true,
  });
}

export async function runChiefTurn(agent: LlmAgent, team: string, text: string): Promise<string> {
  const runner = new InMemoryRunner({ agent, appName: `chief-${team}` });
  const chunks: string[] = [];
  for await (const event of runner.runEphemeral({
    userId: team,
    newMessage: { role: "user", parts: [{ text: `Team: ${team}\n\n${text}` }] },
  })) {
    if (event.errorMessage) {
      if (event.errorMessage.includes("Spend cap exceeded")) {
        const spent = new Error(event.errorMessage);
        spent.name = "SpendCapError";
        throw spent;
      }
      const line = event.errorMessage.split("\n")[0] ?? "";
      if (line.startsWith("Fix:") && line.toLowerCase().includes("credential")) {
        const missing = new Error(line);
        missing.name = "BedrockCredentialsError";
        throw missing;
      }
      if (line.startsWith("Fix:")) throw new Error(line);
      throw new Error(line === "" ? "Fix: Bedrock did not answer." : `Fix: Bedrock did not answer. ${line}`);
    }
    if (isFinalResponse(event)) {
      const textPart = event.content?.parts?.map((part) => part.text ?? "").join("") ?? "";
      if (textPart) chunks.push(textPart);
    }
  }
  return chunks.join("\n");
}
