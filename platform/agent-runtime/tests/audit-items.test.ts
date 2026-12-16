import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { BaseLlm, type BaseLlmConnection, type LlmRequest, type LlmResponse } from "@google/adk";

import { requireOwnerYes } from "../src/approvals.ts";
import { buildAgentCard } from "../src/a2a-server.ts";
import { createAdkChief } from "../src/adk-chief.ts";
import { SqliteTeamMemory } from "../src/memory.ts";
import { cronMatches, dueRoutines, type ConfiguredRoutine } from "../src/routines.ts";
import { wireRuntime } from "../src/wire.ts";

const root = fileURLToPath(new URL("../../..", import.meta.url));

class SilentModel extends BaseLlm {
  constructor() {
    super({ model: "silent" });
  }

  async *generateContentAsync(_request: LlmRequest, _stream?: boolean): AsyncGenerator<LlmResponse, void> {}

  async connect(_request: LlmRequest): Promise<BaseLlmConnection> {
    throw new Error("no live connection");
  }
}

test("the platform runtime wires the ADK chief and Agent2Agent 0.3 from config", () => {
  const base = readFileSync(join(root, "config/base.yaml"), "utf8");
  const manifest = JSON.parse(readFileSync(join(root, "platform/agent-runtime/package.json"), "utf8")) as {
    dependencies: Record<string, string>;
  };
  assert.match(base, /framework: google-adk/);
  assert.match(manifest.dependencies["@google/adk"] ?? "", /^\^?2\./);
  assert.match(manifest.dependencies["@a2a-js/sdk"] ?? "", /^\^?0\.3\./);
  const wired = wireRuntime({
    agents: { chief_of_staff: { framework: "google-adk" } },
    memory: { backend: "sqlite" },
  });
  assert.equal(wired.chiefFramework, "google-adk");
  assert.equal(wired.a2aProtocol, "0.3.0");
  const memory = new SqliteTeamMemory(":memory:");
  const chief = createAdkChief({
    team: "payments",
    model: new SilentModel(),
    memory,
    drafts: { drafts: [] },
  });
  memory.close();
  assert.equal(chief.name, "chief_of_staff");
  const card = buildAgentCard("engineer", "builds", "http://127.0.0.1:9/", "build");
  assert.equal(card.protocolVersion, "0.3.0");
  const spikeChief = readFileSync(join(root, "spikes/runtime/src/chief/agent.ts"), "utf8");
  const spikeHandoff = readFileSync(join(root, "spikes/runtime/src/a2a/handoff.ts"), "utf8");
  const spikeServer = readFileSync(join(root, "spikes/runtime/src/a2a/stub-server.ts"), "utf8");
  assert.equal(spikeChief.includes("new LlmAgent"), false);
  assert.equal(spikeChief.includes("FunctionTool"), false);
  assert.match(spikeChief, /createAdkChief/);
  assert.equal(spikeHandoff.includes("RemoteA2AAgent"), false);
  assert.equal(spikeServer.includes("@a2a-js/sdk"), false);
  assert.match(spikeHandoff, /@trio\/agent-runtime/);
  assert.match(spikeServer, /@trio\/agent-runtime/);
});

test("memory is sqlite and the config does not claim mem0", async () => {
  const base = readFileSync(join(root, "config/base.yaml"), "utf8");
  const schema = readFileSync(join(root, "config/schema/base.schema.json"), "utf8");
  assert.match(base, /backend: sqlite/);
  assert.equal(base.includes("mem0"), false);
  assert.equal(schema.includes("mem0"), false);
  const memory = new SqliteTeamMemory(":memory:");
  const fact = await memory.remember("payments", "the fare is 2500 cents");
  assert.deepEqual(await memory.recall("payments", "fare"), [fact]);
  assert.deepEqual(await memory.recall("orders", "fare"), []);
  assert.deepEqual(await memory.forget("orders", fact.id), { forgotten: false });
  assert.deepEqual(await memory.forget("payments", fact.id), { forgotten: true });
  memory.close();
});

test("the payments weekly cleanup cron is due on Monday at 09:00 UTC", () => {
  const text = readFileSync(join(root, "config/teams/payments/routines.yaml"), "utf8");
  const routine: ConfiguredRoutine = { name: "weekly-cleanup", schedule: "0 9 * * 1", says: "Weekly cleanup is due." };
  assert.match(text, /name: weekly-cleanup/);
  assert.match(text, /schedule: "0 9 \* \* 1"/);
  assert.equal(cronMatches(routine.schedule, new Date("2026-12-14T09:00:00Z")), true);
  assert.equal(cronMatches(routine.schedule, new Date("2026-12-14T09:01:00Z")), false);
  assert.equal(cronMatches(routine.schedule, new Date("2026-12-15T09:00:00Z")), false);
  assert.deepEqual(dueRoutines([routine], new Date("2026-12-14T09:00:00Z")).map((item) => item.name), ["weekly-cleanup"]);
});

test("send and delete need the owner's yes", () => {
  const base = readFileSync(join(root, "config/base.yaml"), "utf8");
  assert.match(base, /send: owner/);
  assert.match(base, /delete: owner/);
  assert.throws(() => requireOwnerYes("send", undefined), /send needs the owner's yes/);
  assert.throws(() => requireOwnerYes("delete", undefined), /delete needs the owner's yes/);
  assert.throws(() => requireOwnerYes("send", { action: "delete", by: "owner" }), /send needs the owner's yes/);
  requireOwnerYes("send", { action: "send", by: "owner" });
  requireOwnerYes("delete", { action: "delete", by: "owner" });
});
