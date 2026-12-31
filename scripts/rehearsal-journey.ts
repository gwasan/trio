import { createServer, type Server } from "node:http";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { SMOKE_CHAT_MESSAGE } from "../template/app/deploy/app-stack.mjs";
import { docker, DOCKER, PASSWORDS, startRehearsal, TEAMS, type Rehearsal } from "./rehearse-release.ts";

export type JourneyResult = { readonly ok: boolean; readonly lines: string[] };

const NOTE = "docs/architecture/rehearsal-note.md";

function changeFiles(team: string): Record<string, string> {
  const owner = team === "alpha" || team === "beta" ? team : "alpha";
  return {
    ["apps/web/app/" + owner + "/page.tsx"]: [
      "export default function ContextPage() {",
      "  return (",
      '    <section className="hero">',
      "      <h1>" + owner + "</h1>",
      "      <p>Bounded context module.</p>",
      '<p data-testid="' + owner + '-note">Updated by team ' + owner + ' during the release rehearsal.</p>',
      "    </section>",
      "  );",
      "}",
      "",
    ].join("\n"),
    ["apps/web/tests/" + owner + "/journey.spec.ts"]: [
      'import { expect, test } from "@playwright/test";',
      "",
      'test("' + owner + ' page shows its note without scrolling on mobile viewport", async ({ page }) => {',
      "  await page.setViewportSize({ width: 390, height: 844 });",
      '  await page.goto("/' + owner + '");',
      '  const note = page.getByTestId("' + owner + '-note");',
      "  await expect(note).toBeVisible();",
      "  const box = await note.boundingBox();",
      "  const viewport = page.viewportSize();",
      "  expect(box).not.toBeNull();",
      "  expect(viewport).not.toBeNull();",
      "  if (box && viewport) {",
      "    expect(box.y + box.height).toBeLessThanOrEqual(viewport.height);",
      "  }",
      "});",
      "",
    ].join("\n"),
  };
}

function teamFromPrompt(text: string): string {
  const named = /^Team: ([a-z-]+)$/m.exec(text);
  if (named !== null) return named[1]!;
  const dirs = [...text.matchAll(/teams\/([a-z-]+)\/checkout/g)].map((m) => m[1]);
  const branches = [...text.matchAll(/trio\/([a-z-]+)\//g)].map((m) => m[1]);
  const match = dirs.length > 0 ? ["", dirs.at(-1)] : branches.length > 0 ? ["", branches.at(-1)] : /team ([a-z-]+)/.exec(text);
  return match?.[1] ?? "alpha";
}

export function startStubModel(): Promise<{ url: string; server: Server; calls: string[] }> {
  const calls: string[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      let text = "";
      let messages: { role?: unknown; content?: unknown; tool_calls?: unknown }[] = [];
      let hasTools = false;
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { messages?: { role?: unknown; content?: unknown; tool_calls?: unknown }[]; tools?: unknown[] };
        messages = body.messages ?? [];
        hasTools = Array.isArray(body.tools) && body.tools.length > 0;
        text = messages.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))).join("\n");
      } catch {
        text = "";
      }
      const engineer = hasTools || text.includes("You are the Trio Engineer");
      calls.push(engineer ? "engineer" : "chat");
      res.writeHead(200, { "content-type": "application/json" });
      if (engineer) {
        const wrote = messages.some((m) => m.role === "tool" || m.role === "assistant" && Array.isArray(m.tool_calls));
        if (wrote) {
          res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "Wrote the page note and its journey spec." }, finish_reason: "stop" }] }));
          return;
        }
        const team = teamFromPrompt(text);
        const toolCalls = Object.entries(changeFiles(team)).map(([path, content], index) => ({
          id: "call_" + String(index + 1),
          type: "function",
          function: { name: "write_file", arguments: JSON.stringify({ path, content }) },
        }));
        res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: null, tool_calls: toolCalls }, finish_reason: "tool_calls" }] }));
        return;
      }
      const content = JSON.stringify({
        reply: "I drafted a short plan with acceptance criteria.",
        options: [
          { id: "approve-build", label: "Approve and build", detail: "Dispatch Engineer, then Quality Assurance." },
          { id: "adjust-scope", label: "Adjust scope", detail: "Keep chatting to narrow or widen the request." },
          { id: "hold", label: "Hold for now", detail: "Save the plan without starting work." },
        ],
      });
      res.end(JSON.stringify({ choices: [{ message: { content } }] }));
    });
  });
  return new Promise((done) => {
    server.listen(0, "0.0.0.0", () => {
      const address = server.address();
      const port = address !== null && typeof address === "object" ? address.port : 0;
      done({ url: "http://host.docker.internal:" + String(port) + "/v1", server, calls });
    });
  });
}

function auth(team: string): string {
  return "Basic " + Buffer.from(team + ":" + PASSWORDS[team]).toString("base64");
}

async function post(base: string, path: string, body: unknown, team: string): Promise<{ status: number; text: string }> {
  const response = await fetch(base + path, { method: "POST", headers: { "content-type": "application/json", authorization: auth(team) }, body: JSON.stringify(body) });
  return { status: response.status, text: await response.text() };
}

type Card = { id?: string; purpose?: string; options?: { id: string }[] };
type Msg = { role: string; bot: string; text: string; blocks: { kind: string; payload?: Card }[] };

function messages(text: string): Msg[] {
  try {
    return (JSON.parse(text) as { messages?: Msg[] }).messages ?? [];
  } catch {
    return [];
  }
}

function lastCard(text: string, purpose: string): Card | undefined {
  const visible = messages(text).filter((m) => !m.archived);
  const lastUser = visible.map((m) => m.role).lastIndexOf("user");
  const turn = visible.slice(lastUser + 1).filter((m) => m.role === "assistant");
  return turn.flatMap((m) => m.blocks ?? []).filter((b) => b.kind === "option-card" && b.payload?.purpose === purpose).map((b) => b.payload!).at(-1);
}

function hasPlan(text: string): boolean {
  return lastCard(text, "plan") !== undefined;
}

async function pastCharter(base: string, team: string, text: string): Promise<string> {
  for (let i = 0; i < 12; i += 1) {
    const card = lastCard(text, "charter");
    if (card?.id === undefined) break;
    const response = await post(base, "/team/" + team + "/select", { bot: "chief-of-staff", cardId: card.id, optionIds: ["skip-slot"] }, team);
    if (response.status !== 200) return response.text;
    text = response.text;
  }
  return text;
}

function dryRunSnapshot(rehearsal: Rehearsal, team: string, message: string): Record<string, string> {
  const files = ["teams/" + team + "/state.db", "workspace-memory.sqlite"].flatMap((file) => [file, file + "-wal", file + "-shm", file + "-journal"]);
  files.push("cross-team-requests.json");
  const code = [
    'const fs = require("node:fs");',
    'const { createHash } = require("node:crypto");',
    "const files = " + JSON.stringify(files) + ";",
    "const result = {};",
    "for (const file of files) {",
    '  const path = "/var/lib/trio/" + file;',
    '  result[file] = fs.existsSync(path) ? createHash("sha256").update(fs.readFileSync(path)).digest("hex") : "absent";',
    "}",
    "process.stdout.write(JSON.stringify(result));",
  ].join(";");
  const result = spawnSync(DOCKER, ["exec", "--user", "0", rehearsal.container, "node", "-e", code], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  if (result.status !== 0) throw new Error("Fix: could not snapshot the data folder for " + team + ": " + String(result.stderr ?? ""));
  const snapshot = JSON.parse(String(result.stdout)) as Record<string, string>;
  const logs = docker(["logs", rehearsal.container]);
  if (!logs.ok) throw new Error("Fix: could not read the rehearsal container logs.");
  snapshot["container log lines containing the dry-run message"] = String(logs.out.split(message).length - 1);
  return snapshot;
}

export async function runJourney(rehearsal: Rehearsal): Promise<JourneyResult> {
  const lines: string[] = [];
  let ok = true;
  const note = (line: string, pass: boolean): void => {
    lines.push((pass ? "PASS " : "FAIL ") + line);
    if (!pass) ok = false;
  };
  for (const team of TEAMS) {
    const login = await fetch(rehearsal.base + "/team/" + team + "/workspace", { headers: { authorization: auth(team) } });
    note(team + " login HTTP " + String(login.status), login.status === 200);
    const goal = SMOKE_CHAT_MESSAGE;
    const hello = await post(rehearsal.base, "/team/" + team + "/chat", { bot: "chief-of-staff", message: "Hello." }, team);
    note(team + " first chat HTTP " + String(hello.status), hello.status === 200);
    const charterDone = await pastCharter(rehearsal.base, team, hello.text);
    const charterLeft = lastCard(charterDone, "charter") !== undefined;
    note(team + " charter set " + (charterLeft || hello.status !== 200 ? "no" : "yes"), !charterLeft && hello.status === 200);
    const first = await post(rehearsal.base, "/team/" + team + "/chat", { bot: "chief-of-staff", message: goal }, team);
    note(team + " shell goal HTTP " + String(first.status), first.status === 200);
    const planned = await pastCharter(rehearsal.base, team, first.text);
    note(team + " plan reply " + (hasPlan(planned) ? "present" : "missing"), hasPlan(planned));
    const before = dryRunSnapshot(rehearsal, team, goal);
    const smoke = await post(rehearsal.base, "/team/" + team + "/smoke-chat", { bot: "chief-of-staff", message: goal }, team);
    const after = dryRunSnapshot(rehearsal, team, goal);
    let dry: { team?: string; dryRun?: boolean; replied?: boolean; plan?: boolean; failed?: boolean; reply?: string } = {};
    try {
      dry = JSON.parse(smoke.text) as typeof dry;
    } catch {
      dry = {};
    }
    const reply = typeof dry.reply === "string" ? dry.reply.trim() : "";
    note(team + " dry-run chat HTTP " + String(smoke.status), smoke.status === 200);
    note(team + " dry-run chat reply " + (reply !== "" ? "present" : "missing") + ": " + reply.slice(0, 200).replace(/\s+/g, " "), dry.team === team && dry.dryRun === true && dry.replied === true && dry.failed === false && reply !== "" && !reply.startsWith("Fix:"));
    note(team + " dry-run chat plan " + (dry.plan === true ? "present" : "missing"), dry.plan === true);
    const changed = Object.keys(before).filter((file) => before[file] !== after[file]);
    const stateExists = before["teams/" + team + "/state.db"] !== undefined && before["teams/" + team + "/state.db"] !== "absent";
    note(team + " dry-run chat wrote nothing to state.db, shared requests or workspace memory" + (changed.length > 0 ? "; changed: " + changed.join(", ") : ""), stateExists && changed.length === 0 && Object.keys(after).length === Object.keys(before).length);
  }
  const shared = join(rehearsal.data, "cross-team-requests.json");
  let records: { sourceTeam: string; ownerTeam: string; contract: string }[] = [];
  try {
    records = JSON.parse(readFileSync(shared, "utf8")) as typeof records;
  } catch {
    records = [];
  }
  note("cross-team requests saved: " + JSON.stringify(records.map((r) => r.sourceTeam + "->" + r.ownerTeam)), records.length > 0);
  note("no team requested itself", records.every((r) => r.sourceTeam !== r.ownerTeam));
  const owners = [...new Set(records.filter((r) => r.sourceTeam === "platform").map((r) => r.ownerTeam))];
  for (const owner of owners) {
    const seen = await post(rehearsal.base, "/team/" + owner + "/chat", { bot: "chief-of-staff", message: "Show my status." }, owner);
    const surfaced = messages(seen.text).some((m) => m.text.includes("requested by team platform") || m.text.includes("platform"));
    note(owner + " sees the request from platform", seen.status === 200 && surfaced);
    const plan = lastCard(seen.text, "plan") ?? lastCard(await pastCharter(rehearsal.base, owner, seen.text), "plan");
    if (plan?.id === undefined) {
      note(owner + " has a plan card for the incoming request", false);
      continue;
    }
    const built = await post(rehearsal.base, "/team/" + owner + "/select", { bot: "chief-of-staff", cardId: plan.id, optionIds: ["approve-build"] }, owner);
    const texts = messages(built.text).map((m) => m.bot + ": " + m.text.slice(0, 300));
    lines.push("INFO " + owner + " build HTTP " + String(built.status) + " " + JSON.stringify(texts.slice(-6)));
  }
  const bare = join(rehearsal.work, "repos/example/web.git");
  const refs = spawnSync("git", ["-C", bare, "for-each-ref", "--format=%(refname:short)", "refs/heads"], { encoding: "utf8" }).stdout.split("\n").filter((line) => line !== "");
  lines.push("INFO web repo branches: " + refs.join(" "));
  for (const owner of owners) {
    const teamRefs = refs.filter((ref) => ref.startsWith("trio/" + owner + "/"));
    const landed = teamRefs.filter((ref) => {
      const files = spawnSync("git", ["-C", bare, "diff", "--name-only", "main", ref], { encoding: "utf8" }).stdout.split("\n");
      return files.some((file) => file.startsWith("apps/web/app/" + owner + "/"));
    });
    note(owner + " build landed a commit on " + (landed.join(" ") || "no branch") + " in the throwaway web repo", landed.length > 0);
  }
  if (owners.length === 0) note("platform raised requests that a receiving team could build", false);
  void existsSync;
  return { ok, lines };
}

export async function runBeforeCase(packDir: string): Promise<JourneyResult> {
  const lines: string[] = [];
  let ok = true;
  const rehearsal = await startRehearsal(process.cwd(), packDir);
  try {
    for (const team of TEAMS) {
      const hello = await post(rehearsal.base, "/team/" + team + "/chat", { bot: "chief-of-staff", message: "Hello." }, team);
      await pastCharter(rehearsal.base, team, hello.text);
      const goal = await post(rehearsal.base, "/team/" + team + "/chat", { bot: "chief-of-staff", message: SMOKE_CHAT_MESSAGE }, team);
      const reproduced = goal.status === 400 && goal.text.includes("ENOENT") && goal.text.includes(".trio-delivery");
      lines.push((reproduced ? "PASS " : "FAIL ") + "before case " + team + " shell goal after charter HTTP " + String(goal.status) + " " + goal.text.slice(0, 160).replace(/\s+/g, " "));
      if (!reproduced) ok = false;
    }
  } finally {
    rehearsal.stop();
  }
  return { ok, lines };
}

if (process.argv[1] !== undefined && process.argv[1].endsWith("rehearsal-journey.ts")) {
  const stub = await startStubModel();
  process.env.TRIO_REHEARSAL_MODEL_URL = stub.url;
  const beforeIndex = process.argv.indexOf("--before");
  if (beforeIndex !== -1) {
    const before = await runBeforeCase(process.argv[beforeIndex + 1] ?? "");
    console.log(before.lines.join("\n"));
    console.log(before.ok ? "BEFORE CASE PASS" : "BEFORE CASE FAIL");
    stub.server.close();
    process.exit(before.ok ? 0 : 1);
  }
  const rehearsal = await startRehearsal(process.cwd(), process.argv[2] ?? "release");
  try {
    const result = await runJourney(rehearsal);
    console.log(result.lines.join("\n"));
    console.log("stub calls: " + JSON.stringify(stub.calls));
    console.log(result.ok ? "JOURNEY PASS" : "JOURNEY FAIL");
    if (process.argv.includes("--keep")) console.log("kept " + rehearsal.container + " " + rehearsal.work);
  } finally {
    stub.server.close();
    if (!process.argv.includes("--keep")) rehearsal.stop();
  }
}
