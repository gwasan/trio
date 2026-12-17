import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

/**
 * The same table the agent runtime opens with node:sqlite.
 * The team comes from the caller. It is never read out of the stored text.
 */
export function openMemory(file) {
  if (file !== ":memory:") mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE IF NOT EXISTS memories (
      id TEXT PRIMARY KEY,
      team TEXT NOT NULL,
      text TEXT NOT NULL
    )
  `);
  return db;
}

export function remember(db, team, text) {
  db.prepare("INSERT INTO memories (id, team, text) VALUES (?, ?, ?)").run(randomUUID(), team, text);
}

export function recall(db, team, query) {
  const needle = typeof query === "string" ? query : "";
  const rows = db
    .prepare(
      "SELECT text FROM memories WHERE team = ? AND (? = '' OR instr(text, ?) > 0) ORDER BY id",
    )
    .all(team, needle, needle);
  return rows.map((row) => String(row.text));
}

export function forget(db, team, text) {
  db.prepare("DELETE FROM memories WHERE team = ? AND text = ?").run(team, text);
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (raw === "") {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch (error) {
        reject(error);
      }
    });
    request.on("error", reject);
  });
}

function teamAndText(body) {
  if (typeof body !== "object" || body === null) return null;
  const team = "team" in body ? body.team : undefined;
  const text = "text" in body ? body.text : undefined;
  const query = "query" in body ? body.query : undefined;
  if (typeof team !== "string" || team === "") return null;
  return {
    team,
    text: typeof text === "string" ? text : "",
    query: typeof query === "string" ? query : "",
  };
}

export function start(port, file) {
  const db = openMemory(file);
  const server = createServer((request, response) => {
    const send = (status, payload) => {
      response.writeHead(status, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      });
      response.end(JSON.stringify(payload));
    };
    if (request.method === "GET" && request.url === "/health") {
      send(200, { status: "ok", backend: "sqlite" });
      return;
    }
    if (request.method !== "POST") {
      send(405, { error: "Method not allowed" });
      return;
    }
    readBody(request)
      .then((body) => {
        const parsed = teamAndText(body);
        if (parsed === null) {
          send(400, { error: "Fix: send JSON with a team." });
          return;
        }
        if (request.url === "/remember") {
          if (parsed.text === "") {
            send(400, { error: "Fix: remember needs text." });
            return;
          }
          remember(db, parsed.team, parsed.text);
          send(200, { ok: true });
          return;
        }
        if (request.url === "/recall") {
          send(200, { facts: recall(db, parsed.team, parsed.query || parsed.text) });
          return;
        }
        if (request.url === "/forget") {
          forget(db, parsed.team, parsed.text);
          send(200, { ok: true });
          return;
        }
        send(404, { error: "Not found" });
      })
      .catch(() => {
        send(400, { error: "Fix: send JSON." });
      });
  });
  server.on("close", () => {
    db.close();
  });
  server.listen(port, "0.0.0.0");
  return server;
}

function isDirectRun() {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  return import.meta.url === pathToFileURL(entry).href;
}

if (isDirectRun()) {
  const port = Number(process.env.PORT ?? "8000");
  const file = process.env.MEMORY_FILE ?? "/data/memory.sqlite";
  if (!Number.isInteger(port) || port <= 0) {
    console.error("Fix: set PORT to a positive integer.");
    process.exit(1);
  }
  start(port, file);
  console.log(`memory listening on ${port}`);
}
