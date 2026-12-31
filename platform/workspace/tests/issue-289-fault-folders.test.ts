import assert from "node:assert/strict";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { spawn } from "node:child_process";

import { start } from "../../portal/src/server.ts";

process.env.TRIO_DELIVERY_MODE = "github";
delete process.env.TRIO_PROVIDER;

const TEAMS = ["platform", "alpha", "beta", "architect", "delta"] as const;
const PASSWORDS: Record<string, string> = Object.fromEntries(TEAMS.map((team) => [team, team + "-secret-pass"]));

const write = (root: string, rel: string, text: string): void => {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};

function teamYaml(paths: readonly string[]): string {
  return [
    "targetRepos:",
    "  - name: web",
    "    repo: example/web",
    "    defaultBranch: main",
    "    path: products/web",
    "    ownedPaths:",
    ...paths.map((p) => '      - "' + p + '"'),
    "  - name: api",
    "    repo: example/api",
    "    defaultBranch: main",
    "    path: products/api",
    "",
  ].join("\n");
}

function configRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "trio-289-config-"));
  write(root, "trio.config.yaml", JSON.stringify({
    defaultOwner: "delta",
    products: [
      { name: "web", repo: "example/web", defaultBranch: "main", role: "frontend", stack: "nextjs", path: "products/web", contexts: ["alpha", "beta"] },
      { name: "api", repo: "example/api", defaultBranch: "main", role: "backend", stack: "nestjs", path: "products/api" },
    ],
  }));
  write(root, "config/teams/platform/team.yaml", teamYaml(["apps/web/app/page.tsx", "apps/web/app/layout.tsx", "apps/web/app/context-nav.tsx", "apps/web/app/globals.css"]));
  write(root, "config/teams/alpha/team.yaml", teamYaml(["apps/web/app/alpha/**", "apps/web/tests/alpha/**", "apps/api/src/alpha/**"]));
  write(root, "config/teams/beta/team.yaml", teamYaml(["apps/web/app/beta/**", "apps/web/tests/beta/**", "apps/api/src/beta/**"]));
  write(root, "config/teams/architect/team.yaml", teamYaml(["packages/api-contract/**"]));
  write(root, "config/teams/delta/team.yaml", teamYaml(["docs/architecture/**"]));
  return root;
}

function chmodTree(root: string, dirMode: number, fileMode: number): void {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const full = join(root, entry.name);
    if (entry.isDirectory()) chmodTree(full, dirMode, fileMode);
    else chmodSync(full, fileMode);
  }
  chmodSync(root, dirMode);
}


type Fault = "missing" | "read-only" | "empty";
type Area = "config root" | "data dir" | "checkout";
type Msg = { role: string; text: string; archived?: boolean; blocks?: { kind: string; payload?: { id?: string; purpose?: string } }[] };

function latestTurnCards(text: string, purpose: string): { id?: string; purpose?: string }[] {
  let messages: Msg[] = [];
  try {
    messages = (JSON.parse(text) as { messages?: Msg[] }).messages ?? [];
  } catch {
    return [];
  }
  const visible = messages.filter((m) => !m.archived);
  const lastUser = visible.map((m) => m.role).lastIndexOf("user");
  return visible.slice(lastUser + 1).filter((m) => m.role === "assistant").flatMap((m) => m.blocks ?? []).filter((b) => b.kind === "option-card" && b.payload?.purpose === purpose).map((b) => b.payload!);
}

function assistantReplies(text: string): string[] {
  try {
    return ((JSON.parse(text) as { messages?: Msg[] }).messages ?? []).filter((m) => m.role === "assistant").map((m) => m.text);
  } catch {
    return [];
  }
}

async function chatUnderFault(area: Area, fault: Fault) {
  const base = mkdtempSync(join(tmpdir(), "trio-289-fault-"));
  const root = configRoot();
  let dataDir = join(base, "data");
  mkdirSync(dataDir, { recursive: true });
  const checkout = join(dataDir, "teams", "platform", "checkout", "example__web");
  mkdirSync(checkout, { recursive: true });
  write(checkout, "apps/web/app/alpha/page.tsx", "export default function Page() { return null; }\n");
  write(checkout, "apps/web/app/alpha/nav.ts", "export const nav = { href: \"/alpha\", label: \"alpha\" };\n");
  let appRoot = root;
  if (area === "config root" && fault === "missing") appRoot = join(base, "absent-config");
  if (area === "config root" && fault === "empty") {
    rmSync(root, { recursive: true, force: true });
    mkdirSync(root);
  }
  if (area === "config root" && fault === "read-only") chmodTree(root, 0o555, 0o444);
  if (area === "data dir" && fault === "missing") dataDir = join(base, "absent-data");
  if (area === "checkout" && fault === "missing") rmSync(checkout, { recursive: true, force: true });
  if (area === "checkout" && fault === "empty") {
    rmSync(checkout, { recursive: true, force: true });
    mkdirSync(checkout, { recursive: true });
  }
  if (area === "checkout" && fault === "read-only") chmodTree(checkout, 0o555, 0o444);
  process.env.TRIO_APP_ROOT = appRoot;
  process.env.TRIO_DATA_DIR = dataDir;
  const server = start(0, PASSWORDS);
  await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  const url = "http://127.0.0.1:" + String(port);
  const authorization = "Basic " + Buffer.from("platform:" + PASSWORDS.platform).toString("base64");
  const post = async (path: string, body: unknown) => {
    const response = await fetch(url + path, { method: "POST", headers: { "content-type": "application/json", authorization }, body: JSON.stringify(body) });
    return { status: response.status, text: await response.text() };
  };
  const statuses: number[] = [];
  let last = "";
  try {
    const hello = await post("/team/platform/chat", { bot: "chief-of-staff", message: "Hello." });
    statuses.push(hello.status);
    last = hello.text;
    for (let i = 0; i < 10; i += 1) {
      const card = latestTurnCards(last, "charter").at(-1)?.id;
      if (card === undefined) break;
      const selected = await post("/team/platform/select", { bot: "chief-of-staff", cardId: card, optionIds: ["skip-slot"] });
      statuses.push(selected.status);
      if (selected.status !== 200) break;
      last = selected.text;
    }
    const goal = await post("/team/platform/chat", { bot: "chief-of-staff", message: "Build the product shell and the pages for every team." });
    statuses.push(goal.status);
    last = goal.text;
    const result = {
      statuses,
      text: last,
      replies: assistantReplies(last),
      goalReplies: (() => {
        try {
          const messages = ((JSON.parse(last) as { messages?: Msg[] }).messages ?? []);
          const lastUser = messages.map((m) => m.role).lastIndexOf("user");
          return messages.slice(lastUser + 1).filter((m) => m.role === "assistant").map((m) => m.text);
        } catch {
          return [] as string[];
        }
      })(),
      plan: latestTurnCards(last, "plan").length > 0,
      dataDir,
      appRoot,
      checkout,
      dataExists: existsSync(dataDir),
      teamState: existsSync(join(dataDir, "teams", "platform", "state.db")),
      shared: existsSync(join(dataDir, "cross-team-requests.json")) ? readFileSync(join(dataDir, "cross-team-requests.json"), "utf8") : "",
      checkoutEntries: existsSync(checkout) ? readdirSync(checkout).sort() : undefined,
    };
    return result;
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    for (const dir of [root, base]) {
      try { chmodTree(dir, 0o755, 0o644); } catch { }
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

function assertPlan(result: Awaited<ReturnType<typeof chatUnderFault>>): void {
  const detail = JSON.stringify({ statuses: result.statuses, replies: result.goalReplies.map((r) => r.slice(0, 200)) });
  assert.ok(result.statuses.every((status) => status === 200), detail);
  assert.ok(result.goalReplies.length > 0, "chief of staff stayed silent: " + detail);
  assert.equal(result.goalReplies.some((reply) => reply.startsWith("Fix: ")), false, detail);
  assert.equal(result.plan, true, "no plan card: " + detail);
}

function assertFix(result: Awaited<ReturnType<typeof chatUnderFault>>, words: readonly string[]): void {
  const detail = JSON.stringify({ statuses: result.statuses, replies: result.goalReplies.map((r) => r.slice(0, 300)) });
  assert.ok(result.statuses.every((status) => status === 200), detail);
  assert.ok(result.goalReplies.length > 0, "chief of staff stayed silent: " + detail);
  const fix = result.goalReplies.find((reply) => reply.startsWith("Fix: "));
  assert.ok(fix !== undefined, "no Fix reply: " + detail);
  for (const word of words) assert.ok(fix.toLowerCase().includes(word.toLowerCase()), "Fix reply does not mention " + word + ": " + fix);
  assert.doesNotMatch(fix, /ENOENT|EACCES|EROFS|ENOTDIR|mkdir/);
  assert.equal(result.plan, false, detail);
}

test("#289 missing config root: chat answers with a Fix reply naming the configuration folder and how to restore it", async () => {
  const result = await chatUnderFault("config root", "missing");
  assertFix(result, [result.appRoot, "missing", "Restore"]);
});

test("#289 empty config root: chat answers with a Fix reply naming the configuration folder and how to restore it", async () => {
  const result = await chatUnderFault("config root", "empty");
  assertFix(result, [result.appRoot, "empty", "Restore"]);
});

test("#289 read-only config root: chat answers with a plan and saves cross-team requests in the data dir", async () => {
  const result = await chatUnderFault("config root", "read-only");
  assertPlan(result);
  assert.ok(result.shared.includes("alpha"), "cross-team requests not saved: " + result.shared);
});

test("#289 missing data dir: the data dir is created and chat answers with a plan", async () => {
  const result = await chatUnderFault("data dir", "missing");
  assertPlan(result);
  assert.equal(result.dataExists, true, "data dir was not created");
  assert.equal(result.teamState, true, "team state was not created in the data dir");
  assert.ok(result.shared.includes("alpha"), "cross-team requests not saved: " + result.shared);
});

test("#289 empty data dir: chat answers with a plan and saves cross-team requests in the data dir", async () => {
  const result = await chatUnderFault("data dir", "empty");
  assertPlan(result);
  assert.ok(result.shared.includes("alpha"), "cross-team requests not saved: " + result.shared);
});

test("#289 missing checkout: chat answers with a plan and saves cross-team requests in the data dir without the checkout", async () => {
  const result = await chatUnderFault("checkout", "missing");
  assertPlan(result);
  assert.ok(result.shared.includes("alpha"), "cross-team requests not saved: " + result.shared);
});

test("#289 empty checkout: chat answers with a plan and saves cross-team requests in the data dir", async () => {
  const result = await chatUnderFault("checkout", "empty");
  assertPlan(result);
  assert.ok(result.shared.includes("alpha"), "cross-team requests not saved: " + result.shared);
});

test("#289 read-only checkout: chat answers with a plan and saves cross-team requests in the data dir", async () => {
  const result = await chatUnderFault("checkout", "read-only");
  assertPlan(result);
  assert.ok(result.shared.includes("alpha"), "cross-team requests not saved: " + result.shared);
});

test("#289 read-only data dir: the portal fails fast at startup with a Fix message naming the data dir and saying it must be writable", async () => {
  const root = configRoot();
  const dataDir = mkdtempSync(join(tmpdir(), "trio-289-ro-data-"));
  chmodSync(dataDir, 0o555);
  const passwords = join(root, "passwords.json");
  writeFileSync(passwords, JSON.stringify(PASSWORDS));
  try {
    const child = spawn(process.execPath, ["--experimental-strip-types", "platform/portal/src/server.ts"], {
      cwd: process.cwd(),
      env: { ...process.env, PORT: "18931", TRIO_APP_ROOT: root, TRIO_DATA_DIR: dataDir, TRIO_TEAM_PASSWORDS_FILE: passwords, TRIO_DELIVERY_MODE: "github" },
    });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => { output += String(chunk); });
    child.stderr.on("data", (chunk: Buffer) => { output += String(chunk); });
    const exit = await new Promise<number | null>((resolve) => {
      const timer = setTimeout(() => { child.kill("SIGKILL"); resolve(null); }, 20000);
      child.on("exit", (code) => { clearTimeout(timer); resolve(code); });
    });
    assert.notEqual(exit, null, "portal kept running on a read-only data dir: " + output);
    assert.notEqual(exit, 0, output);
    assert.match(output, /^Fix: /m, output);
    assert.ok(output.includes(dataDir), output);
    assert.match(output, /must be writable/, output);
    assert.doesNotMatch(output, /unable to open database file/, output);
  } finally {
    chmodSync(dataDir, 0o755);
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});
