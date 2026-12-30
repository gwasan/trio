import { createServer, type Server } from "node:http";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { docker, PASSWORDS, startRehearsal, TEAMS, type Rehearsal } from "./rehearse-release.ts";

export type JourneyResult = { readonly ok: boolean; readonly lines: string[] };

const NOTE = "docs/architecture/rehearsal-note.md";

function manifest(team: string): string {
  const path = team === "platform" ? "apps/web/app/page.tsx" : "apps/web/app/" + team + "/page.tsx";
  const files: Record<string, string> = {
    [path]: "export default function Page() {\n  return <main>" + team + " page</main>;\n}\n",
    ["tests/" + team + "/page.test.js"]: "const assert = require(\"node:assert/strict\");\nconst { test } = require(\"node:test\");\ntest(\"" + team + " page\", async () => { const { createServer } = require(\"node:http\"); assert.equal(typeof createServer, \"function\"); });\n",
  };
  if (team === "platform") delete files["tests/platform/page.test.js"];
  return ["SUMMARY: Add the " + team + " page.", "TEST_COMMAND: npm test", "DOCKERFILE_PATH: Dockerfile", "", ...Object.entries(files).flatMap(([file, content]) => ["<<<FILE: " + file + ">>>", content.trimEnd(), "<<<END_FILE>>>"])].join("\n");
}

function teamFromPrompt(text: string): string {
  const match = /trio\/([a-z-]+)\//.exec(text) ?? /team ([a-z-]+)/.exec(text);
  return match?.[1] ?? "alpha";
}

export function startStubModel(): Promise<{ url: string; server: Server; calls: string[] }> {
  const calls: string[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      let text = "";
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { messages?: { content?: unknown }[] };
        text = (body.messages ?? []).map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))).join("\n");
      } catch {
        text = "";
      }
      const engineer = text.includes("You are the Trio Engineer");
      calls.push(engineer ? "engineer" : "chat");
      const content = engineer
        ? manifest(teamFromPrompt(text))
        : JSON.stringify({
            reply: "I drafted a short plan with acceptance criteria.",
            options: [
              { id: "approve-build", label: "Approve and build", detail: "Dispatch Engineer, then Quality Assurance." },
              { id: "adjust-scope", label: "Adjust scope", detail: "Keep chatting to narrow or widen the request." },
              { id: "hold", label: "Hold for now", detail: "Save the plan without starting work." },
            ],
          });
      res.writeHead(200, { "content-type": "application/json" });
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
  return messages(text).flatMap((m) => m.blocks ?? []).filter((b) => b.kind === "option-card" && b.payload?.purpose === purpose).map((b) => b.payload!).at(-1);
}

function hasPlan(text: string): boolean {
  return lastCard(text, "plan") !== undefined;
}

async function pastCharter(base: string, team: string, text: string): Promise<string> {
  for (let i = 0; i < 9 && !hasPlan(text); i += 1) {
    const card = lastCard(text, "charter");
    if (card?.id === undefined) break;
    const response = await post(base, "/team/" + team + "/select", { bot: "chief-of-staff", cardId: card.id, optionIds: ["skip-slot"] }, team);
    if (response.status !== 200) return response.text;
    text = response.text;
  }
  return text;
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
    const goal = team === "platform" ? "Build the product shell and the pages for every team." : "Build the " + team + " page and show the shell navigation for every team.";
    const first = await post(rehearsal.base, "/team/" + team + "/chat", { bot: "chief-of-staff", message: goal }, team);
    note(team + " first chat HTTP " + String(first.status), first.status === 200);
    const planned = await pastCharter(rehearsal.base, team, first.text);
    note(team + " plan reply " + (hasPlan(planned) ? "present" : "missing"), hasPlan(planned));
    const smoke = await post(rehearsal.base, "/team/" + team + "/smoke-chat", { bot: "chief-of-staff", message: goal }, team);
    lines.push("INFO " + team + " dry-run chat HTTP " + String(smoke.status) + " " + smoke.text);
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
  void docker;
  return { ok, lines };
}

if (process.argv[1] !== undefined && process.argv[1].endsWith("rehearsal-journey.ts")) {
  const stub = await startStubModel();
  process.env.TRIO_REHEARSAL_MODEL_URL = stub.url;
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
