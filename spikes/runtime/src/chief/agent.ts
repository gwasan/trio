import { FunctionTool, InMemoryRunner, LlmAgent, isFinalResponse } from "@google/adk";
import { z } from "zod";

import type { TeamMemory } from "../memory.js";
import { BedrockLlm } from "../model/bedrock-llm.js";
import { ModelAdapter } from "../model/adapter.js";
import { validateChecks, type AcceptanceCheck } from "../work-item.js";

export interface SpecDraft {
  why: string;
  checks: AcceptanceCheck[];
}

export interface DraftBox {
  drafts: SpecDraft[];
}

const checkSchema = z.object({
  number: z.number().int().describe("Acceptance check number, starting at 1."),
  says: z.string().describe("What the check says, in plain language."),
  test: z.string().describe("Repository path of the test that proves the check."),
});

/**
 * The chief of staff is a Google ADK LlmAgent. Memory tools are bound to
 * one team. The model cannot name a different team.
 */
export function createChiefAgent(options: {
  team: string;
  adapter: ModelAdapter;
  memory: TeamMemory;
  drafts: DraftBox;
  sleep: (ms: number) => Promise<void>;
}): LlmAgent {
  const { team, memory, drafts } = options;
  const writeWorkItem = new FunctionTool({
    name: "write_work_item",
    description: "Writes the work item spec and its acceptance checks for this team only.",
    parameters: z.object({
      why: z.string().describe("Why this work is needed."),
      checks: z.array(checkSchema).min(1).describe("Acceptance checks. Each one names the test that proves it."),
    }),
    execute: async ({ why, checks }) => {
      const parsed: AcceptanceCheck[] = checks.map((check) => ({
        number: check.number,
        says: check.says,
        test: check.test,
      }));
      validateChecks(parsed);
      drafts.drafts.push({ why, checks: parsed });
      const fact = await memory.remember(team, why);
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
    model: new BedrockLlm(options.adapter, options.sleep),
    instruction: `You are the chief of staff for one team. Team: ${team}. When a request arrives, call write_work_item with acceptance checks. Each check needs plain-language text and a test path. Use recall_memory for this team only. Do not change code.`,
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
    if (event.errorMessage) chunks.push(event.errorMessage);
    if (isFinalResponse(event)) {
      const textPart = event.content?.parts?.map((part) => part.text ?? "").join("") ?? "";
      if (textPart) chunks.push(textPart);
    }
  }
  return chunks.join("\n");
}
