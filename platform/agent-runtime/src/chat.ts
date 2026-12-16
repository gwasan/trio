import { BaseLlm, setLogger, type BaseLlmConnection, type LlmRequest, type LlmResponse } from "@google/adk";

import { createAdkChief, runChiefTurn } from "./adk-chief.ts";
import { SqliteTeamMemory } from "./memory.ts";

const TEAM_NAME = /^[a-z][a-z0-9-]{0,31}$/;

setLogger(null);

class FakeChiefModel extends BaseLlm {
  static override readonly supportedModels: Array<string | RegExp> = [/^fake-chief$/];

  constructor() {
    super({ model: "fake-chief" });
  }

  async *generateContentAsync(_request: LlmRequest, _stream?: boolean): AsyncGenerator<LlmResponse, void> {
    yield {
      content: { role: "model", parts: [{ text: "The chief of staff will take this to the team." }] },
      turnComplete: true,
    };
  }

  connect(_request: LlmRequest): Promise<BaseLlmConnection> {
    return Promise.reject(new Error("Live model connections are not used."));
  }
}

/**
 * The portal chat panel posts here. The reply is the chief of staff agent's
 * turn. The default model is the fake provider, so the portal does not call
 * a paid model.
 */
export async function acceptTeamChat(team: string, text: string, model: BaseLlm = new FakeChiefModel()): Promise<string> {
  if (!TEAM_NAME.test(team)) throw new Error("Fix: the team name is not allowed.");
  const message = text.trim();
  if (message === "") throw new Error("Fix: the message is empty.");
  if (message.length > 2000) throw new Error("Fix: the message is too long.");
  const memory = new SqliteTeamMemory(":memory:");
  try {
    const agent = createAdkChief({ team, model, memory, drafts: { drafts: [] } });
    const reply = (await runChiefTurn(agent, team, message)).trim();
    if (reply === "") throw new Error("Fix: the chief of staff did not answer.");
    return reply;
  } finally {
    memory.close();
  }
}
