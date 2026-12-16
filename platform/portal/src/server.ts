import { createHmac, createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

import { acceptTeamChat } from "@trio/runtime";

import { portalLinks, type PortalLink } from "./links.ts";
import { loadPasswordFile, passwordMatches, presentedPassword, type TeamPasswords } from "./passwords.ts";
import { renderIndex, renderPage, renderPassword } from "./page.ts";

export type PortalOptions = {
  readonly root?: string;
  readonly secretsFile?: string;
};

type ScreenModule = {
  renderScreen?: () => string;
};

type ApiModule = {
  listPayments?: (seed: unknown) => readonly unknown[];
};

const frameworkRoot = join(dirname(fileURLToPath(import.meta.url)), "../../..");

function resolveRoot(explicit: string | undefined): string {
  if (explicit !== undefined && explicit !== "") return resolve(explicit);
  const fromEnv = process.env.TRIO_APP_ROOT;
  if (fromEnv !== undefined && fromEnv !== "") return resolve(fromEnv);
  if (existsSync(join(process.cwd(), "trio.config.yaml"))) return process.cwd();
  return frameworkRoot;
}

function insideRoot(root: string, file: string): boolean {
  const rel = relative(resolve(root), resolve(file));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

function secretsAllowed(root: string, file: string): boolean {
  if (!insideRoot(root, file)) return true;
  const rel = relative(resolve(root), resolve(file));
  return rel === "test-results/portal.secret" || rel.startsWith(`test-results${rel.includes("\\") ? "\\" : "/"}`);
}

function secretId(reference: string): string | undefined {
  if (!reference.startsWith("secret://")) return undefined;
  return reference.slice("secret://".length);
}

function ensureDevSecrets(root: string, file: string): void {
  if (process.env.TRIO_DEV_SECRETS !== "1" || existsSync(file) || !secretsAllowed(root, file)) return;
  mkdirSync(dirname(file), { recursive: true });
  const lines = portalLinks(root).map((link) => {
    const id = secretId(link.passwordSecret) ?? "";
    return `${id}=${randomBytes(24).toString("hex")}`;
  });
  writeFileSync(file, `${lines.join("\n")}\n`, { mode: 0o600 });
}

function loadSecrets(root: string, file: string | undefined): ReadonlyMap<string, string> {
  const secrets = new Map<string, string>();
  if (file === undefined || !secretsAllowed(root, file) || !existsSync(file)) return secrets;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    secrets.set(trimmed.slice(0, eq), trimmed.slice(eq + 1));
  }
  return secrets;
}

function sameSecret(left: string, right: string): boolean {
  const a = createHash("sha256").update(left).digest();
  const b = createHash("sha256").update(right).digest();
  return timingSafeEqual(a, b);
}

function sessionValue(team: string, password: string): string {
  return createHmac("sha256", password).update(team).digest("hex");
}

function cookieValue(header: string | undefined, name: string): string | undefined {
  if (header === undefined) return undefined;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
}

function bearer(header: string | undefined): string | undefined {
  if (header === undefined || !header.startsWith("Bearer ")) return undefined;
  const value = header.slice("Bearer ".length);
  return value === "" ? undefined : value;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolveBody, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 2048) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolveBody(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function send(
  res: ServerResponse,
  status: number,
  contentType: string,
  body: string,
  extra: Record<string, string> = {},
): void {
  res.writeHead(status, { "content-type": contentType, "cache-control": "no-store", ...extra });
  res.end(body);
}

async function screenHtml(root: string, team: string): Promise<string> {
  const screen = join(root, "apps", team, "web", "src/index.ts");
  if (!existsSync(screen)) return `<h1>${team}</h1><p>No screen in this step.</p>`;
  const loaded = (await import(pathToFileURL(screen).href)) as ScreenModule;
  if (typeof loaded.renderScreen !== "function") return `<h1>${team}</h1><p>No screen in this step.</p>`;
  return loaded.renderScreen();
}

async function paymentList(root: string, team: string): Promise<string | undefined> {
  const api = join(root, "apps", team, "api", "src/index.ts");
  const seedFile = join(root, "apps", team, "api", "seed/payments.json");
  if (!existsSync(api) || !existsSync(seedFile)) return undefined;
  const loaded = (await import(pathToFileURL(api).href)) as ApiModule;
  if (typeof loaded.listPayments !== "function") return undefined;
  const seed = JSON.parse(readFileSync(seedFile, "utf8")) as unknown;
  return JSON.stringify({ payments: loaded.listPayments(seed) });
}

function linkFor(root: string, team: string): PortalLink | undefined {
  return portalLinks(root).find((link) => link.team === team);
}

function passwordFor(link: PortalLink, secrets: ReadonlyMap<string, string>): string | undefined {
  const id = secretId(link.passwordSecret);
  if (id === undefined) return undefined;
  return secrets.get(id);
}

function allowed(
  team: string,
  link: PortalLink,
  secrets: ReadonlyMap<string, string>,
  presented: string | undefined,
  cookie: string | undefined,
): boolean {
  const expected = passwordFor(link, secrets);
  if (expected === undefined || expected === "") return false;
  if (presented !== undefined && sameSecret(presented, expected)) return true;
  const expectedCookie = sessionValue(team, expected);
  return cookie !== undefined && cookie !== "" && sameSecret(cookie, expectedCookie);
}

function asPortalOptions(value: PortalOptions | TeamPasswords): PortalOptions | undefined {
  if ("root" in value || "secretsFile" in value || Object.keys(value).length === 0) return value;
  return undefined;
}

function demoRoot(): string {
  const candidates = [
    join(frameworkRoot, "template/fixtures/demo"),
    join(frameworkRoot, "..", "template/fixtures/demo"),
  ];
  return candidates.find((candidate) => existsSync(join(candidate, "apps/payments/api/src/index.ts"))) ?? frameworkRoot;
}

function denyBasic(team: string, req: IncomingMessage, res: ServerResponse, passwords: TeamPasswords): boolean {
  const expected = passwords[team];
  if (expected !== undefined && passwordMatches(expected, presentedPassword(req.headers.authorization))) return false;
  res.writeHead(401, {
    "content-type": "text/plain; charset=utf-8",
    "cache-control": "no-store",
    "www-authenticate": 'Basic realm="trio"',
  });
  res.end("Unauthorized");
  return true;
}

function startWithTeamPasswords(port: number, passwords: TeamPasswords): Server {
  const server = createServer((req, res) => {
    void handlePasswords(req, res, passwords).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : "portal failed";
      if (!res.headersSent) send(res, 500, "text/plain; charset=utf-8", message);
    });
  });
  server.listen(port, "0.0.0.0");
  return server;
}

async function handlePasswords(req: IncomingMessage, res: ServerResponse, passwords: TeamPasswords): Promise<void> {
  if (req.method !== "GET" && req.method !== "HEAD") {
    send(res, 405, "text/plain; charset=utf-8", "Method not allowed");
    return;
  }
  const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
  const teams = Object.keys(passwords);
  if (path === "/health") {
    send(res, 200, "application/json; charset=utf-8", JSON.stringify({ status: "ok" }));
    return;
  }
  if (path === "/v1/payments") {
    if (denyBasic("payments", req, res, passwords)) return;
    const json = await paymentList(demoRoot(), "payments");
    send(res, 200, "application/json; charset=utf-8", json ?? JSON.stringify({ payments: [] }));
    return;
  }
  if (path === "/") {
    send(res, 200, "text/html; charset=utf-8", renderIndex(teams));
    return;
  }
  const team = /^\/team\/([a-z][a-z0-9-]{0,31})$/.exec(path)?.[1];
  if (team === undefined || passwords[team] === undefined) {
    send(res, 404, "text/plain; charset=utf-8", "Not found");
    return;
  }
  if (denyBasic(team, req, res, passwords)) return;
  const main = await screenHtml(demoRoot(), team);
  send(res, 200, "text/html; charset=utf-8", renderPage(team, main, teams));
}

export function start(port = 8080, options: PortalOptions | TeamPasswords | null = {}): Server {
  const given = options ?? {};
  const portal = asPortalOptions(given);
  if (portal === undefined) return startWithTeamPasswords(port, given);
  const root = resolveRoot(portal.root);
  const secretsFile = portal.secretsFile ?? (process.env.TRIO_SECRETS_FILE === "" ? undefined : process.env.TRIO_SECRETS_FILE);
  if (secretsFile !== undefined) ensureDevSecrets(root, secretsFile);
  const secrets = loadSecrets(root, secretsFile);
  const server = createServer((req, res) => {
    void handle(req, res, root, secrets).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : "portal failed";
      if (!res.headersSent) send(res, 500, "text/plain; charset=utf-8", message);
    });
  });
  server.listen(port, "0.0.0.0");
  return server;
}

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  root: string,
  secrets: ReadonlyMap<string, string>,
): Promise<void> {
  if (req.method !== "GET" && req.method !== "HEAD" && req.method !== "POST") {
    send(res, 405, "text/plain; charset=utf-8", "Method not allowed");
    return;
  }
  const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
  const teams = portalLinks(root).map((link) => link.team);
  if (path === "/health") {
    send(res, 200, "application/json; charset=utf-8", JSON.stringify({ status: "ok" }));
    return;
  }
  if (path === "/") {
    send(res, 200, "text/html; charset=utf-8", renderIndex(teams));
    return;
  }
  const chatTeam = /^\/team\/([a-z][a-z0-9-]{0,31})\/chat$/.exec(path)?.[1];
  if (chatTeam !== undefined) {
    if (req.method !== "POST") {
      send(res, 405, "text/plain; charset=utf-8", "Method not allowed");
      return;
    }
    const chatLink = linkFor(root, chatTeam);
    if (chatLink === undefined) {
      send(res, 404, "text/plain; charset=utf-8", "Not found");
      return;
    }
    const body = await readBody(req);
    const params = new URLSearchParams(body);
    const presented = bearer(req.headers.authorization) ?? params.get("password") ?? undefined;
    const cookie = cookieValue(req.headers.cookie, `trio_${chatTeam}`);
    if (!allowed(chatTeam, chatLink, secrets, presented, cookie)) {
      send(res, 401, "text/plain; charset=utf-8", "Unauthorized");
      return;
    }
    try {
      const reply = await acceptTeamChat(chatTeam, params.get("message") ?? "");
      send(res, 200, "text/html; charset=utf-8", renderPage(chatTeam, await screenHtml(root, chatTeam), teams, reply));
    } catch (error) {
      send(res, 400, "text/plain; charset=utf-8", error instanceof Error ? error.message : "Fix: the chat message was refused.");
    }
    return;
  }
  const listed = /^\/v1\/([a-z][a-z0-9-]{0,31})$/.exec(path)?.[1];
  const team = listed ?? /^\/team\/([a-z][a-z0-9-]{0,31})$/.exec(path)?.[1];
  if (team === undefined) {
    send(res, 404, "text/plain; charset=utf-8", "Not found");
    return;
  }
  const link = linkFor(root, team);
  if (link === undefined) {
    send(res, 404, "text/plain; charset=utf-8", "Not found");
    return;
  }
  let presented = bearer(req.headers.authorization);
  if (req.method === "POST") {
    const body = await readBody(req);
    presented = new URLSearchParams(body).get("password") ?? presented ?? undefined;
  }
  const cookie = cookieValue(req.headers.cookie, `trio_${team}`);
  if (!allowed(team, link, secrets, presented, cookie)) {
    send(res, 401, "text/html; charset=utf-8", renderPassword(team, teams));
    return;
  }
  if (listed !== undefined) {
    const json = await paymentList(root, team);
    if (json === undefined) {
      send(res, 404, "text/plain; charset=utf-8", "Not found");
      return;
    }
    send(res, 200, "application/json; charset=utf-8", json);
    return;
  }
  const html = renderPage(team, await screenHtml(root, team), teams);
  const extra: Record<string, string> = {};
  if (req.method === "POST") {
    const expected = passwordFor(link, secrets) ?? "";
    extra["set-cookie"] = `trio_${team}=${sessionValue(team, expected)}; HttpOnly; SameSite=Lax; Path=/`;
  }
  send(res, 200, "text/html; charset=utf-8", html, extra);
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
  const passwordFile = process.env.TRIO_TEAM_PASSWORDS_FILE;
  const portalMode = process.env.TRIO_APP_ROOT !== undefined || process.env.TRIO_SECRETS_FILE !== undefined;
  let server: Server;
  try {
    const passwords = !portalMode && passwordFile !== undefined ? loadPasswordFile(passwordFile) : undefined;
    server = passwords === undefined ? start(port) : start(port, passwords);
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Fix: the team password file could not be read.");
    process.exit(1);
  }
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
