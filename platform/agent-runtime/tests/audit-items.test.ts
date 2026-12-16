import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { BaseLlm, type BaseLlmConnection, type LlmRequest, type LlmResponse } from "@google/adk";

import { deleteRecord, send } from "../src/approvals.ts";
import { buildAgentCard } from "../src/a2a-server.ts";
import { createAdkChief } from "../src/adk-chief.ts";
import { SqliteTeamMemory } from "../src/memory.ts";
import { cronMatches, dueRoutines, nextCron, type ConfiguredRoutine } from "../src/routines.ts";
import { loadTeamRoutines, loadTrioConfig, startRuntime } from "../src/start.ts";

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
  const loaded = loadTrioConfig(join(root, "config/base.yaml"));
  const wired = startRuntime(root);
  const entry = readFileSync(join(root, "spikes/runtime/src/chief/runtime.ts"), "utf8");
  const starter = readFileSync(join(root, "platform/agent-runtime/src/start.ts"), "utf8");
  assert.equal(loaded.agents.chief_of_staff.framework, "google-adk");
  assert.equal(loaded.memory.backend, "sqlite");
  assert.match(entry, /startRuntime\(/);
  assert.match(starter, /return wireRuntime\(loadTrioConfig\(/);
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
  assert.match(spikeHandoff, /@trio\/runtime/);
  assert.match(spikeServer, /@trio\/runtime/);
});

test("memory is sqlite and the config names no other memory product", async () => {
  const base = readFileSync(join(root, "config/base.yaml"), "utf8");
  const schema = readFileSync(join(root, "config/schema/base.schema.json"), "utf8");
  const gone = ["me", "m0"].join("");
  assert.match(base, /backend: sqlite/);
  assert.equal(base.includes(gone), false);
  assert.equal(schema.includes(gone), false);
  const memory = new SqliteTeamMemory(":memory:");
  const fact = await memory.remember("payments", "the fare is 2500 cents");
  assert.deepEqual(await memory.recall("payments", "fare"), [fact]);
  assert.deepEqual(await memory.recall("orders", "fare"), []);
  assert.deepEqual(await memory.forget("orders", fact.id), { forgotten: false });
  assert.deepEqual(await memory.forget("payments", fact.id), { forgotten: true });
  memory.close();
});

test("the payments weekly cleanup cron is due on Monday at 09:00 UTC", () => {
  const routines = loadTeamRoutines(join(root, "template/fixtures/demo/config/teams/payments/routines.yaml"));
  const routine: ConfiguredRoutine | undefined = routines[0];
  assert.ok(routine);
  assert.equal(routine.name, "weekly-cleanup");
  assert.equal(routine.schedule, "0 9 * * 1");
  assert.equal(cronMatches(routine.schedule, new Date("2026-12-14T09:00:00Z")), true);
  assert.equal(cronMatches(routine.schedule, new Date("2026-12-14T09:01:00Z")), false);
  assert.equal(cronMatches(routine.schedule, new Date("2026-12-15T09:00:00Z")), false);
  assert.deepEqual(dueRoutines([routine], new Date("2026-12-14T09:00:00Z")).map((item) => item.name), ["weekly-cleanup"]);
  assert.equal(new Date(nextCron(routine.schedule, Date.parse("2026-12-14T09:00:00Z"))).toISOString(), "2026-12-21T09:00:00.000Z");
  const scheduler = readFileSync(join(root, "spikes/runtime/src/chief/runtime.ts"), "utf8");
  assert.equal(scheduler.includes("everyMinutes"), false);
  assert.match(scheduler, /nextCron\(/);
  const dir = mkdtempSync(join(tmpdir(), "trio-cron-"));
  const bad = join(dir, "routines.yaml");
  writeFileSync(bad, "team: payments\nroutines:\n  - { name: bad, schedule: \"99 99 * * *\", says: \"Nope.\" }\n");
  assert.throws(() => loadTeamRoutines(bad), /Fix:/);
});

test("send and delete need the owner's yes", () => {
  const base = readFileSync(join(root, "config/base.yaml"), "utf8");
  assert.match(base, /send: owner/);
  assert.match(base, /delete: owner/);
  assert.throws(() => send("hello", undefined), /send needs the owner's yes/);
  assert.throws(() => deleteRecord("fact-1", undefined), /delete needs the owner's yes/);
  assert.throws(() => send("hello", { action: "delete", by: "owner" }), /send needs the owner's yes/);
  assert.equal(send("hello", { action: "send", by: "owner" }), "hello");
  assert.equal(deleteRecord("fact-1", { action: "delete", by: "owner" }), "fact-1");
});

test("OpenHands lives in the platform runtime and names the team", () => {
  const spikeLaunch = readFileSync(join(root, "spikes/runtime/src/engineer/openhands.ts"), "utf8");
  const platformLaunch = readFileSync(join(root, "platform/agent-runtime/src/openhands.ts"), "utf8");
  assert.equal(spikeLaunch.includes("docker"), false);
  assert.match(spikeLaunch, /@trio\/runtime/);
  assert.match(platformLaunch, /--headless/);
  assert.match(platformLaunch, /trio-\$\{options\.team\}-task-/);
});
