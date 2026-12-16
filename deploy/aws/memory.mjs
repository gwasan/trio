import { createServer } from "node:http";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";

export function emptyStore() {
  return [];
}

export function loadStore(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    if (!Array.isArray(parsed)) return emptyStore();
    return parsed.filter(
      (row) =>
        typeof row === "object" &&
        row !== null &&
        typeof row.team === "string" &&
        typeof row.text === "string",
    );
  } catch {
    return emptyStore();
  }
}

export function remember(rows, team, text) {
  return [...rows, { team, text }];
}

export function recall(rows, team, query) {
  return rows
    .filter((row) => row.team === team && (query === "" || row.text.includes(query)))
    .map((row) => row.text);
}

export function forget(rows, team, text) {
  return rows.filter((row) => !(row.team === team && row.text === text));
}

function save(file, rows) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(rows)}\n`, "utf8");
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
  let rows = loadStore(file);
  const server = createServer((request, response) => {
    const send = (status, payload) => {
      response.writeHead(status, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      });
      response.end(JSON.stringify(payload));
    };
    if (request.method === "GET" && request.url === "/health") {
      send(200, { status: "ok" });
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
          rows = remember(rows, parsed.team, parsed.text);
          save(file, rows);
          send(200, { ok: true });
          return;
        }
        if (request.url === "/recall") {
          send(200, { facts: recall(rows, parsed.team, parsed.query || parsed.text) });
          return;
        }
        if (request.url === "/forget") {
          rows = forget(rows, parsed.team, parsed.text);
          save(file, rows);
          send(200, { ok: true });
          return;
        }
        send(404, { error: "Not found" });
      })
      .catch(() => {
        send(400, { error: "Fix: send JSON." });
      });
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
  const file = process.env.MEMORY_FILE ?? "/data/memory.json";
  if (!Number.isInteger(port) || port <= 0) {
    console.error("Fix: set PORT to a positive integer.");
    process.exit(1);
  }
  start(port, file);
  console.log(`memory listening on ${port}`);
}
