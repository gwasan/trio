import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { health, listPayments } from "@trio/payments-api";
import { renderScreen as renderAccounts } from "@trio/accounts-screen";
import { renderScreen as renderCatalog } from "@trio/catalog-screen";
import { renderScreen as renderOrders } from "@trio/orders-screen";
import { renderPaymentsMain } from "@trio/payments-screen";
import { renderScreen as renderSupport } from "@trio/support-screen";

import { renderIndex, renderPage } from "./page.ts";
import { loadPasswordFile, passwordMatches, presentedPassword, type TeamPasswords } from "./passwords.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const seed = JSON.parse(readFileSync(join(root, "apis/payments/seed/payments.json"), "utf8")) as unknown;
const payments = listPayments(seed);

const placeholders: Record<string, () => string> = {
  orders: renderOrders,
  catalog: renderCatalog,
  accounts: renderAccounts,
  support: renderSupport,
};

function denied(team: string, req: IncomingMessage, res: ServerResponse, passwords: TeamPasswords | null): boolean {
  if (passwords === null) return false;
  const expected = passwords[team];
  if (expected !== undefined && passwordMatches(expected, presentedPassword(req.headers.authorization))) {
    return false;
  }
  res.writeHead(401, {
    "content-type": "text/plain; charset=utf-8",
    "cache-control": "no-store",
    "www-authenticate": 'Basic realm="trio"',
  });
  res.end("Unauthorized");
  return true;
}

export function handle(req: IncomingMessage, res: ServerResponse, passwords: TeamPasswords | null = null): void {
  if (req.method !== "GET" && req.method !== "HEAD") {
    send(res, 405, "text/plain; charset=utf-8", "Method not allowed");
    return;
  }
  const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
  if (path === "/health") {
    send(res, 200, "application/json; charset=utf-8", JSON.stringify(health()));
    return;
  }
  if (path === "/v1/payments") {
    if (denied("payments", req, res, passwords)) return;
    send(res, 200, "application/json; charset=utf-8", JSON.stringify({ payments }));
    return;
  }
  if (path === "/") {
    send(res, 200, "text/html; charset=utf-8", renderIndex());
    return;
  }
  if (path === "/team/payments") {
    if (denied("payments", req, res, passwords)) return;
    send(res, 200, "text/html; charset=utf-8", renderPage("payments", renderPaymentsMain(payments)));
    return;
  }
  const team = /^\/team\/([a-z]+)$/.exec(path)?.[1];
  const render = team === undefined ? undefined : placeholders[team];
  if (render !== undefined && team !== undefined) {
    if (denied(team, req, res, passwords)) return;
    send(res, 200, "text/html; charset=utf-8", renderPage(team, render()));
    return;
  }
  send(res, 404, "text/plain; charset=utf-8", "Not found");
}

function send(res: ServerResponse, status: number, contentType: string, body: string): void {
  res.writeHead(status, { "content-type": contentType, "cache-control": "no-store" });
  res.end(body);
}

export function start(port: number, passwords: TeamPasswords | null = null): Server {
  const server = createServer((req, res) => {
    handle(req, res, passwords);
  });
  server.listen(port, "0.0.0.0");
  return server;
}

function isDirectRun(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  const port = Number(process.env.PORT ?? "8080");
  if (!Number.isInteger(port) || port <= 0) {
    console.error("Fix: set PORT to a positive integer.");
    process.exit(1);
  }
  let passwords: TeamPasswords | null = null;
  try {
    passwords = loadPasswordFile(process.env.TRIO_TEAM_PASSWORDS_FILE) ?? null;
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Fix: the team password file could not be read.");
    process.exit(1);
  }
  const server = start(port, passwords);
  server.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code === "EADDRINUSE") {
      console.error(`Fix: port ${port} is already in use. Stop the other process or set PORT.`);
    } else {
      console.error(error.message);
    }
    process.exit(1);
  });
  console.log(`portal listening on ${port}`);
}
