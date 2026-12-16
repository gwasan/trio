import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

import { resolveProvider } from "./providers.mjs";

export function healthBody(settings) {
  const body = {
    status: "ok",
    role: settings.role,
    provider: settings.id,
    model: settings.model,
    environment: settings.environment,
  };
  if (settings.team !== "") body.team = settings.team;
  return body;
}

export function start(port, settings) {
  const server = createServer((request, response) => {
    if (request.method === "GET" && request.url === "/health") {
      response.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      });
      response.end(JSON.stringify(healthBody(settings)));
      return;
    }
    response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    response.end("Not found");
  });
  server.listen(port, "0.0.0.0");
  return server;
}

function configText(env) {
  const file = env.TRIO_CONFIG;
  if (file === undefined || file === "") return "";
  try {
    return readFileSync(file, "utf8");
  } catch {
    throw new Error(`Fix: cannot read ${file}.`);
  }
}

function isDirectRun() {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  return import.meta.url === pathToFileURL(entry).href;
}

if (isDirectRun()) {
  try {
    const settings = resolveProvider(process.env, configText(process.env));
    const port = Number(process.env.PORT ?? "8091");
    if (!Number.isInteger(port) || port <= 0) {
      console.error("Fix: set PORT to a positive integer.");
      process.exit(1);
    }
    const server = start(port, settings);
    server.on("error", (error) => {
      console.error(error instanceof Error ? error.message : "Fix: the port is not available.");
      process.exit(1);
    });
    console.log(`${settings.role} ${settings.id} on ${port}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Fix: the runtime did not start.");
    process.exit(1);
  }
}
