import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import { realpathSync } from "node:fs";

import { converse, credentialsFromImds, redact } from "./bedrock.mjs";

function send(response, status, body) {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(payload),
  });
  response.end(payload);
}

function readBody(request, limit = 4096) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error("too large"));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });
}

async function defaultConverse(message) {
  const region = process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || "";
  const model = process.env.TRIO_MODEL || "";
  if (!/^[a-z]{2}-[a-z]+-[0-9]$/.test(region)) throw new Error("Fix: set AWS_REGION.");
  if (!/^[a-z0-9][a-z0-9._:-]{0,127}$/.test(model)) throw new Error("Fix: set TRIO_MODEL.");
  const credentials = await credentialsFromImds(fetch);
  return converse({ region, modelId: model, message, credentials, fetchImpl: fetch, now: new Date() });
}

export async function onRequest(request, response, deps = {}) {
  const url = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
  if (request.method === "GET" && (url === "/health" || url === "/agent/health")) {
    send(response, 200, { status: "ok", role: "agent" });
    return;
  }
  if (request.method === "POST" && (url === "/round-trip" || url === "/agent/round-trip")) {
    let raw = "";
    try {
      raw = await readBody(request);
    } catch {
      send(response, 400, { status: "error", message: "Fix: the message was too large." });
      return;
    }
    let message = "Reply with the word ready.";
    if (raw.trim() !== "") {
      try {
        const parsed = JSON.parse(raw);
        if (parsed?.message !== undefined) {
          if (typeof parsed.message !== "string") {
            send(response, 400, { status: "error", message: "Fix: the message must be a string." });
            return;
          }
          message = parsed.message.trim();
        }
      } catch {
        send(response, 400, { status: "error", message: "Fix: the message was not JSON." });
        return;
      }
    }
    if (message === "" || message.length > 500) {
      send(response, 400, { status: "error", message: "Fix: the message must be a short non-empty string." });
      return;
    }
    const secrets = Array.isArray(deps.secrets) ? deps.secrets : [];
    try {
      const reply = await (deps.converse ?? defaultConverse)(message);
      if (typeof reply !== "string" || reply.trim() === "") {
        send(response, 502, { status: "error", message: "Fix: Bedrock returned no text." });
        return;
      }
      send(response, 200, { status: "ok", reply: redact(reply, secrets) });
    } catch (error) {
      const messageText = redact(error instanceof Error ? error.message : "Fix: the round trip failed.", secrets);
      send(response, 502, { status: "error", message: messageText });
    }
    return;
  }
  send(response, 404, { status: "error", message: "Not found" });
}

export function startAgent(port, deps = {}) {
  const server = createServer((request, response) => {
    void onRequest(request, response, deps).catch(() => {
      if (!response.headersSent) send(response, 500, { status: "error", message: "Fix: the agent failed." });
    });
  });
  server.listen(port, deps.host ?? "0.0.0.0");
  return server;
}

function isDirectRun() {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  const port = Number(process.env.PORT ?? "8090");
  if (!Number.isInteger(port) || port <= 0) {
    console.error("Fix: set PORT to a positive integer.");
    process.exit(1);
  }
  const server = startAgent(port);
  server.on("error", (error) => {
    console.error(error instanceof Error ? error.message : "Fix: the port is not available.");
    process.exit(1);
  });
  console.log(`agent round trip on ${port}`);
}
