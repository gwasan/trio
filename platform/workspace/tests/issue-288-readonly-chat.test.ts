import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { start } from "../../portal/src/server.ts";
import { openTeamStore } from "../../team-store/src/index.ts";
import { openWorkspaceMemory } from "../../team-store/src/workspace-memory.ts";
import { CHARTER_SLOTS, writeCharterSlot } from "../src/charter.ts";
import { loadTargetRepos } from "../src/config.ts";
import { handleChat, type EngineContext } from "../src/engine.ts";
import { generateWorkspaceProducts } from "../src/generate-products.ts";

import { probeDeployment, SMOKE_CHAT_MESSAGE } from "../../../template/app/deploy/app-stack.mjs";
import { classifyIntent } from "../src/intent.ts";

process.env.TRIO_DELIVERY_MODE = "github";
delete process.env.TRIO_PROVIDER;
delete process.env.AWS_REGION;
delete process.env.AWS_DEFAULT_REGION;

const TEAMS = ["platform", "alpha", "beta", "architect", "delta"] as const;
const PASSWORDS: Record<string, string> = Object.fromEntries(TEAMS.map((team) => [team, team + "-secret-pass"]));

const write = (root: string, rel: string, text: string): void => {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};

function teamYaml(paths: readonly string[]): string {
  return ["targetRepos:", "  - name: web", "    repo: example/web", "    defaultBranch: main", "    path: products/web", "    ownedPaths:", ...paths.map((p) => '      - "' + p + '"'), ""].join("\n");
}

function configRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "trio-288-config-"));
  write(root, "trio.config.yaml", JSON.stringify({
    defaultOwner: "delta",
    products: [
      { name: "web", repo: "example/web", defaultBranch: "main", role: "frontend", stack: "nextjs", path: "products/web", contexts: ["alpha", "beta"] },
      { name: "api", repo: "example/api", defaultBranch: "main", role: "backend", stack: "nestjs", path: "products/api" },
    ],
  }));
  generateWorkspaceProducts(root);
  rmSync(join(root, "products"), { recursive: true, force: true });
  write(root, "config/teams/platform/team.yaml", teamYaml(["apps/web/app/page.tsx", "apps/web/app/layout.tsx", "apps/web/app/context-nav.tsx", "apps/web/app/globals.css"]));
  write(root, "config/teams/alpha/team.yaml", teamYaml(["apps/web/app/alpha/**", "apps/web/tests/alpha/**", "apps/api/src/alpha/**"]));
  write(root, "config/teams/beta/team.yaml", teamYaml(["apps/web/app/beta/**", "apps/web/tests/beta/**", "apps/api/src/beta/**"]));
  write(root, "config/teams/architect/team.yaml", teamYaml(["packages/api-contract/**"]));
  write(root, "config/teams/delta/team.yaml", teamYaml(["docs/architecture/**"]));
  return root;
}

function readOnly(root: string): void {
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        chmodSync(full, 0o555);
      } else chmodSync(full, 0o444);
    }
  };
  walk(root);
  chmodSync(root, 0o555);
}

function unlock(root: string): void {
  try { chmodSync(root, 0o755); } catch { return; }
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const full = join(root, entry.name);
    if (entry.isDirectory()) unlock(full);
    else chmodSync(full, 0o644);
  }
}

function snapshotTree(root: string): string {
  const out: string[] = [];
  const walk = (dir: string): void => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        out.push("d " + full);
        walk(full);
      } else out.push("f " + full + " " + statSync(full).size + " " + readFileSync(full).toString("base64"));
    }
  };
  walk(root);
  return out.join("\n");
}

async function portal(root: string): Promise<{ base: string; close: () => Promise<void> }> {
  const server = start(0, PASSWORDS);
  void root;
  await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  return { base: "http://127.0.0.1:" + String(port), close: () => new Promise((resolve) => server.close(() => resolve())) };
}

function auth(team: string): string {
  return "Basic " + Buffer.from(team + ":" + PASSWORDS[team]).toString("base64");
}

async function post(base: string, path: string, body: unknown, authorization?: string): Promise<{ status: number; text: string }> {
  const response = await fetch(base + path, {
    method: "POST",
    headers: { "content-type": "application/json", ...(authorization === undefined ? {} : { authorization }) },
    body: JSON.stringify(body),
  });
  return { status: response.status, text: await response.text() };
}

function planCards(snapshot: string): number {
  const parsed = JSON.parse(snapshot) as { messages?: { blocks?: { kind: string; payload?: { purpose?: string } }[] }[] };
  return (parsed.messages ?? []).flatMap((m) => m.blocks ?? []).filter((b) => b.kind === "option-card" && b.payload?.purpose === "plan").length;
}

function resolveCharter(dataDir: string): void {
  const memory = openWorkspaceMemory({ dataDir });
  try {
    for (const slot of CHARTER_SLOTS) writeCharterSlot(memory, { team: "platform", slot, content: "Example " + slot.title.toLowerCase() + " for the rehearsal", sourceRef: "test:charter" });
  } finally {
    memory.close();
  }
}

function charterCardId(snapshot: string): string {
  const parsed = JSON.parse(snapshot) as { messages?: { blocks?: { kind: string; payload?: { id?: string; purpose?: string } }[] }[] };
  const cards = (parsed.messages ?? []).flatMap((m) => m.blocks ?? []).filter((b) => b.kind === "option-card" && b.payload?.purpose === "charter");
  const id = cards.at(-1)?.payload?.id;
  assert.ok(id !== undefined, "no charter card: " + snapshot);
  return id;
}

async function passCharter(base: string, team: string, first: string): Promise<string> {
  let text = first;
  for (let i = 0; i < CHARTER_SLOTS.length + 1 && planCards(text) === 0; i += 1) {
    const response = await post(base, "/team/" + team + "/select", { bot: "chief-of-staff", cardId: charterCardId(text), optionIds: ["skip-slot"] }, auth(team));
    assert.equal(response.status, 200, team + " select " + response.text);
    text = response.text;
  }
  return text;
}

test("#288 deployed topology: first chat message plans and saves cross-team requests in the data dir for every team", async () => {
  const root = configRoot();
  const dataDir = mkdtempSync(join(tmpdir(), "trio-288-data-"));
  process.env.TRIO_DATA_DIR = dataDir;
  process.env.TRIO_TARGET_ROOT = root;
  process.env.TRIO_APP_ROOT = root;
  const cwd = process.cwd();
  process.chdir(root);
  readOnly(root);
  const app = await portal(root);
  try {
    const results: string[] = [];
    for (const team of TEAMS) {
      const goal = team === "platform" ? "Build the product shell and the pages for every team." : "Build the " + team + " page and show the shell navigation for every team.";
      const response = await post(app.base, "/team/" + team + "/chat", { bot: "chief-of-staff", message: goal }, auth(team));
      assert.equal(response.status, 200, team + " " + response.text);
      const planned = await passCharter(app.base, team, response.text);
      assert.ok(planCards(planned) > 0, team + " got no plan: " + planned);
      results.push(team);
    }
    const shared = join(dataDir, "cross-team-requests.json");
    assert.equal(existsSync(shared), true, "requests not saved in data dir");
    const records = JSON.parse(readFileSync(shared, "utf8")) as { sourceTeam: string; ownerTeam: string }[];
    assert.ok(records.some((r) => r.sourceTeam === "platform" && r.ownerTeam !== "platform"), JSON.stringify(records));
    assert.equal(records.some((r) => r.sourceTeam === r.ownerTeam), false);
    assert.equal(existsSync(join(root, "products")), false);
    assert.deepEqual(results, [...TEAMS]);
  } finally {
    await app.close();
    unlock(root);
    process.chdir(cwd);
    rmSync(root, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("#288 planning failure after the user message is saved becomes a chief-of-staff Fix reply", async () => {
  const root = configRoot();
  process.env.TRIO_APP_ROOT = root;
  const dataDir = mkdtempSync(join(tmpdir(), "trio-288-fail-"));
  try {
    const blocked = join(dataDir, "not-a-dir");
    writeFileSync(blocked, "x");
    const store = openTeamStore({ team: "platform", dataDir });
    const ctx: EngineContext = {
      team: "platform",
      store,
      teams: [...TEAMS],
      targetRepos: loadTargetRepos(root, "platform"),
      configRoot: root,
      dataDir: join(blocked, "data"),
    };
    const result = await handleChat(ctx, "chief-of-staff", "Build the product shell and the pages for every team.");
    const replies = result.messages.filter((m) => m.role === "assistant" && m.bot === "chief-of-staff");
    assert.ok(replies.length > 0, JSON.stringify(result.messages));
    const text = replies.map((m) => m.text).join("\n");
    assert.match(text, /^Fix: /m, text);
    assert.doesNotMatch(text, /ENOENT|EACCES|EROFS|mkdir/);
    store.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("#288 dry-run chat requires the team's own login", async () => {
  const root = configRoot();
  process.env.TRIO_APP_ROOT = root;
  const dataDir = mkdtempSync(join(tmpdir(), "trio-288-auth-"));
  process.env.TRIO_DATA_DIR = dataDir;
  const app = await portal(root);
  try {
    const body = { bot: "chief-of-staff", message: "Build the product shell and the pages for every team." };
    assert.equal((await post(app.base, "/team/platform/smoke-chat", body)).status, 401);
    assert.equal((await post(app.base, "/team/platform/smoke-chat", body, auth("alpha"))).status, 403);
    const ok = await post(app.base, "/team/platform/smoke-chat", body, auth("platform"));
    assert.equal(ok.status, 200, ok.text);
    const noCharter = JSON.parse(ok.text) as { replied: boolean; plan: boolean; charter: boolean; failed: boolean };
    assert.equal(noCharter.replied, true, ok.text);
    assert.equal(noCharter.failed, false, ok.text);
    assert.equal(noCharter.charter, true, ok.text);
    assert.equal(noCharter.plan, false, ok.text);
    resolveCharter(dataDir);
    const planned = await post(app.base, "/team/platform/smoke-chat", body, auth("platform"));
    assert.equal(planned.status, 200, planned.text);
    assert.equal((JSON.parse(planned.text) as { plan: boolean }).plan, true, planned.text);
  } finally {
    await app.close();
    rmSync(root, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("#288 dry-run chat accepts only the team's own scope", async () => {
  const root = configRoot();
  process.env.TRIO_APP_ROOT = root;
  const dataDir = mkdtempSync(join(tmpdir(), "trio-288-scope-"));
  process.env.TRIO_DATA_DIR = dataDir;
  const app = await portal(root);
  try {
    const other = await post(app.base, "/team/platform/smoke-chat", { message: "Build the alpha page.", team: "alpha" }, auth("platform"));
    assert.equal(other.status, 403, other.text);
    const scope = await post(app.base, "/team/platform/smoke-chat", { message: "Build the alpha page.", scope: "alpha" }, auth("platform"));
    assert.equal(scope.status, 403, scope.text);
  } finally {
    await app.close();
    rmSync(root, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("#288 dry-run chat is rate-limited per team", async () => {
  const root = configRoot();
  process.env.TRIO_APP_ROOT = root;
  const dataDir = mkdtempSync(join(tmpdir(), "trio-288-rate-"));
  process.env.TRIO_DATA_DIR = dataDir;
  const app = await portal(root);
  try {
    const statuses: number[] = [];
    for (let i = 0; i < 7; i += 1) {
      statuses.push((await post(app.base, "/team/beta/smoke-chat", { message: "Build the beta page." }, auth("beta"))).status);
    }
    assert.deepEqual(statuses.slice(0, 5), [200, 200, 200, 200, 200]);
    assert.equal(statuses[5], 429);
    assert.equal(statuses[6], 429);
  } finally {
    await app.close();
    rmSync(root, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("#288 dry-run chat writes nothing to real team state, shared requests, or logs", async () => {
  const root = configRoot();
  process.env.TRIO_APP_ROOT = root;
  const dataDir = mkdtempSync(join(tmpdir(), "trio-288-dry-"));
  process.env.TRIO_DATA_DIR = dataDir;
  const seed = openTeamStore({ team: "delta", dataDir });
  seed.close();
  const app = await portal(root);
  const before = snapshotTree(dataDir);
  const stateBefore = readFileSync(join(dataDir, "teams", "delta", "state.db")).toString("base64");
  const memoryBefore = readFileSync(join(dataDir, "workspace-memory.sqlite")).toString("base64");
  const logs: string[] = [];
  const original = { log: console.log, error: console.error, warn: console.warn, info: console.info };
  console.log = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
  console.error = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
  console.warn = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
  console.info = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
  try {
    const marker = "Build the delta architecture notes zzmarker288.";
    const response = await post(app.base, "/team/delta/smoke-chat", { message: marker }, auth("delta"));
    assert.equal(response.status, 200, response.text);
    assert.equal(snapshotTree(dataDir), before);
    assert.equal(readFileSync(join(dataDir, "teams", "delta", "state.db")).toString("base64"), stateBefore);
    assert.equal(readFileSync(join(dataDir, "workspace-memory.sqlite")).toString("base64"), memoryBefore);
    assert.equal(existsSync(join(dataDir, "cross-team-requests.json")), false);
    const dry = JSON.parse(response.text) as { replied: boolean; charter: boolean; failed: boolean };
    assert.equal(dry.replied, true, response.text);
    assert.equal(dry.failed, false, response.text);
    assert.equal(dry.charter, true, response.text);
    assert.equal(logs.some((line) => line.includes("zzmarker288")), false, logs.join("\n"));
  } finally {
    Object.assign(console, original);
    await app.close();
    rmSync(root, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  }
});

type DryReply = { replied: boolean; plan: boolean; charter: boolean; failed: boolean; reply: string };

let planningClockOffset = 0;

async function withPlanningPortal(run: (base: string, dataDir: string) => Promise<void>): Promise<void> {
  const originalNow = Date.now;
  planningClockOffset += 61_000;
  Date.now = () => originalNow() + planningClockOffset;
  const root = configRoot();
  const dataDir = mkdtempSync(join(tmpdir(), "trio-291-data-"));
  process.env.TRIO_DATA_DIR = dataDir;
  process.env.TRIO_TARGET_ROOT = root;
  process.env.TRIO_APP_ROOT = root;
  resolveCharter(dataDir);
  const app = await portal(root);
  try {
    await run(app.base, dataDir);
  } finally {
    await app.close();
    Date.now = originalNow;
    rmSync(root, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  }
}

async function liveSmoke(base: string, sent: string[] = []): Promise<{ ok: boolean; detail: string }> {
  const checks = await probeDeployment({
    baseUrl: base,
    teams: ["platform"],
    appTeams: [],
    passwords: { platform: PASSWORDS.platform! },
    fetchImpl: async (url, init) => {
      if (url.endsWith("/smoke-chat")) sent.push((JSON.parse(String(init?.body)) as { message: string }).message);
      return fetch(url, init as RequestInit);
    },
  });
  const check = checks.find((item) => item.label === "platform dry-run chat plan");
  assert.ok(check);
  return check;
}

test("#291 plan and design requests produce a new plan card", async () => {
  const old = "Plan the product shell and the pages for every team.";
  assert.equal(classifyIntent(old).kind, "feature");
  assert.equal(classifyIntent("Design a page for every team.").kind, "feature");
  await withPlanningPortal(async (base) => {
    for (const message of [old, "Design a page for every team."]) {
      const response = await post(base, "/team/platform/smoke-chat", { bot: "chief-of-staff", message }, auth("platform"));
      assert.equal(response.status, 200, response.text);
      const dry = JSON.parse(response.text) as DryReply;
      assert.equal(dry.plan, true, response.text);
      assert.equal(dry.failed, false, response.text);
    }
  });
});

test("#291 an old plan card does not pass a dry-run that returns no new card", async () => {
  await withPlanningPortal(async (base, dataDir) => {
    const first = await post(base, "/team/platform/chat", { bot: "chief-of-staff", message: "Build the product shell and the pages for every team." }, auth("platform"));
    assert.ok(planCards(first.text) > 0, first.text);
    const before = snapshotTree(dataDir);
    const response = await post(base, "/team/platform/smoke-chat", { bot: "chief-of-staff", message: "Hello." }, auth("platform"));
    const dry = JSON.parse(response.text) as DryReply;
    assert.equal(response.status, 200, response.text);
    assert.equal(dry.replied, true, response.text);
    assert.equal(dry.plan, false, response.text);
    const checks = await probeDeployment({
      baseUrl: base, teams: ["platform"], appTeams: [], passwords: { platform: PASSWORDS.platform! },
      fetchImpl: async (url, init) => fetch(url, url.endsWith("/smoke-chat") ? { ...init, body: JSON.stringify({ bot: "chief-of-staff", message: "Hello." }) } as RequestInit : init as RequestInit),
    });
    assert.deepEqual(checks.filter((item) => item.label === "platform dry-run chat plan").map((item) => [item.ok, item.detail]), [[false, "no chief-of-staff plan reply"]]);
    const staleCharter = await probeDeployment({
      baseUrl: base, teams: ["platform"], appTeams: [], passwords: { platform: PASSWORDS.platform! },
      fetchImpl: async (url, init) => url.endsWith("/smoke-chat") ? new Response(JSON.stringify({ replied: true, plan: false, charter: true, failed: false }), { status: 200 }) : fetch(url, init as RequestInit),
    });
    assert.equal(staleCharter.find((item) => item.label === "platform dry-run chat plan")?.ok, false);
    assert.equal((await liveSmoke(base)).ok, true);
    assert.equal(snapshotTree(dataDir), before);
  });
});

function rehearseSmokeMessage(): string[] {
  const dir = mkdtempSync(join(tmpdir(), "trio-291-journey-"));
  try {
    const docker = join(dir, "docker");
    writeFileSync(docker, "#!/bin/sh\n[ \"$1\" = exec ] && printf '{}'\nexit 0\n", { mode: 0o755 });
    const url = new URL("../../../scripts/rehearsal-journey.ts", import.meta.url).href;
    const code = [
      "const { runJourney } = await import(" + JSON.stringify(url) + ");",
      "globalThis.fetch = async (url, init) => {",
      "  if (String(url).endsWith('/smoke-chat')) {",
      "    process.stdout.write('CAPTURED ' + JSON.stringify(JSON.parse(init.body).message) + String.fromCharCode(10));",
      "    process.exit(0);",
      "  }",
      "  return new Response(JSON.stringify({ messages: [] }), { status: 200 });",
      "};",
      "await runJourney({ image: '', container: 'test', base: 'http://127.0.0.1', work: process.cwd(), config: '', data: process.cwd(), stop() {} });",
    ].join("\n");
    const child = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", code], { encoding: "utf8", env: { ...process.env, TRIO_DOCKER: docker }, timeout: 30_000 });
    assert.equal(child.status, 0, child.stderr);
    return child.stdout.split("\n").filter((line) => line.startsWith("CAPTURED ")).map((line) => JSON.parse(line.slice(9)) as string);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("#291 the rehearsal and the live smoke check send the same build message", async () => {
  const live: string[] = [];
  await probeDeployment({
    baseUrl: "http://127.0.0.1", teams: ["platform"], appTeams: [], passwords: { platform: PASSWORDS.platform! },
    fetchImpl: async (url, init) => {
      if (url.endsWith("/smoke-chat")) live.push((JSON.parse(String(init?.body)) as { message: string }).message);
      return new Response(JSON.stringify({ replied: true, plan: true, charter: false, failed: false }), { status: 200 });
    },
  });
  assert.deepEqual(live, [SMOKE_CHAT_MESSAGE]);
  assert.match(SMOKE_CHAT_MESSAGE, /^Build\b/);
  assert.deepEqual(rehearseSmokeMessage(), live);
});
