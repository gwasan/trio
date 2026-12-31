import { createHmac, createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { accessSync, constants, existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

import { answerTurn, clientSource, liveModel, readGraphicalConfig, type GraphicalConfig } from "../../graphical-answers/src/index.ts";
import { loadConfiguredTeams, resolveDataDir } from "../../workspace/src/config.ts";
import { seedCharterPlaceholders } from "../../workspace/src/charter.ts";
import { recoverInterruptedBuilds } from "../../workspace/src/crash-recovery.ts";
import { handleWorkspaceRequest, renderWorkspace } from "../../workspace/src/index.ts";
import { missingPortalSettings } from "./access.ts";
import { portalLinks, type PortalLink } from "./links.ts";
import { loadPasswordFile, passwordMatches, presentedPassword, type TeamPasswords } from "./passwords.ts";
import { renderIndex, renderNotFound, renderPage, renderPassword } from "./page.ts";

export type PortalOptions = {
  readonly root?: string;
  readonly secretsFile?: string;
  readonly configFile?: string;
  readonly graphicalFixtures?: boolean;
  readonly graphicalModel?: "catalog";
  readonly now?: string;
  readonly dataDir?: string;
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

function requestIsHttps(req: IncomingMessage): boolean {
  const socket = req.socket as { encrypted?: boolean };
  if (socket.encrypted === true) return true;
  const forwarded = req.headers["x-forwarded-proto"];
  const value = Array.isArray(forwarded) ? forwarded[0] : forwarded;
  return typeof value === "string" && value.split(",")[0]?.trim().toLowerCase() === "https";
}

function sessionCookie(team: string, password: string, req: IncomingMessage): string {
  const secure = requestIsHttps(req) ? "; Secure" : "";
  return `trio_${team}=${sessionValue(team, password)}; HttpOnly; SameSite=Lax; Path=/${secure}`;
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

function readBody(req: IncomingMessage, limit = 2048): Promise<string> {
  return new Promise((resolveBody, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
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
  if (
    "root" in value ||
    "secretsFile" in value ||
    "configFile" in value ||
    "graphicalFixtures" in value ||
    "graphicalModel" in value ||
    "now" in value ||
    "dataDir" in value ||
    Object.keys(value).length === 0
  ) {
    return value;
  }
  return undefined;
}

type GraphicalSession = {
  readonly settings: GraphicalConfig;
  readonly fixtures: boolean;
  readonly catalogModel: boolean;
  readonly now: Date;
  readonly transitionsFile: string;
};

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

type PasswordSite = {
  readonly passwords: TeamPasswords;
  readonly teams: readonly string[];
  readonly webApps: ReadonlySet<string>;
  readonly root: string;
};

function envList(name: string): string[] {
  return (process.env[name] ?? "").split(",").map((part) => part.trim()).filter((part) => part !== "");
}

function startWithTeamPasswords(port: number, passwords: TeamPasswords): Server {
  const configured = envList("TRIO_TEAMS");
  const teams = configured.length > 0 ? configured : Object.keys(passwords);
  if (teams.length === 0) throw new Error("Fix: set TRIO_TEAMS or add a team to TRIO_TEAM_PASSWORDS_FILE.");
  const unset = teams.filter((team) => !Object.hasOwn(passwords, team));
  if (unset.length > 0) throw new Error(`Fix: add a password for ${unset.join(", ")} to TRIO_TEAM_PASSWORDS_FILE.`);
  const external = new Set(envList("TRIO_EXTERNAL_TEAMS"));
  const appRoot = process.env.TRIO_APP_ROOT ?? "";
  const root = appRoot === "" ? demoRoot() : resolve(appRoot);
  assertDataDirWritable(resolveDataDir(undefined, root));
  seedCharterPlaceholders(resolveDataDir(undefined, root), teams[0] ?? "workspace");
  recoverInterruptedBuilds(resolveDataDir(undefined, root));
  const site: PasswordSite = {
    passwords,
    teams,
    // Only the rendered stack sets TRIO_TEAMS. It serves a web app at /<team> for each team that is not external.
    webApps: new Set(configured.filter((team) => !external.has(team))),
    root,
  };
  const server = createServer((req, res) => {
    void handlePasswords(req, res, site).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : "portal failed";
      if (!res.headersSent) send(res, 500, "text/plain; charset=utf-8", message);
    });
  });
  server.listen(port, "0.0.0.0");
  return server;
}

function passwordTeamAuthed(team: string, req: IncomingMessage, passwords: TeamPasswords): boolean {
  const expected = passwords[team];
  if (expected === undefined) return false;
  const presented = presentedPassword(req.headers.authorization);
  if (passwordMatches(expected, presented)) return true;
  const cookie = cookieValue(req.headers.cookie, `trio_${team}`);
  return cookie !== undefined && cookie !== "" && passwordMatches(sessionValue(team, expected), cookie);
}

function foreignPasswordAuth(team: string, req: IncomingMessage, passwords: TeamPasswords): boolean {
  for (const other of Object.keys(passwords)) {
    if (other === team) continue;
    if (passwordTeamAuthed(other, req, passwords)) return true;
  }
  return false;
}

async function handlePasswords(req: IncomingMessage, res: ServerResponse, site: PasswordSite): Promise<void> {
  const { passwords, teams, webApps, root } = site;
  if (req.method !== "GET" && req.method !== "HEAD" && req.method !== "POST") {
    send(res, 405, "text/plain; charset=utf-8", "Method not allowed");
    return;
  }
  const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
  if (path === "/favicon.ico") {
    send(res, 204, "text/plain; charset=utf-8", "");
    return;
  }
  if (path === "/health") {
    send(res, 200, "application/json; charset=utf-8", JSON.stringify({ status: "ok", role: "portal" }));
    return;
  }
  if (path === "/v1/payments") {
    if (denyBasic("payments", req, res, passwords)) return;
    const json = await paymentList(root, "payments");
    send(res, 200, "application/json; charset=utf-8", json ?? JSON.stringify({ payments: [] }));
    return;
  }
  if (path === "/") {
    send(res, 200, "text/html; charset=utf-8", renderIndex(teams, webApps));
    return;
  }
  const nested = /^\/team\/([a-z][a-z0-9-]{0,31})(\/.*)?$/.exec(path);
  const team = nested?.[1];
  if (team === undefined || !Object.hasOwn(passwords, team)) {
    send(res, 404, "text/html; charset=utf-8", renderNotFound());
    return;
  }
  const expected = passwords[team];
  let presented = presentedPassword(req.headers.authorization);
  if (req.method === "POST" && (nested?.[2] === undefined || nested[2] === "")) {
    const body = await readBody(req);
    presented = new URLSearchParams(body).get("password") ?? presented;
  }
  const cookie = cookieValue(req.headers.cookie, `trio_${team}`);
  const authed =
    (expected !== undefined && passwordMatches(expected, presented)) ||
    (expected !== undefined && cookie !== undefined && cookie !== "" && passwordMatches(sessionValue(team, expected), cookie));
  if (nested?.[2] !== undefined && nested[2] !== "") {
    const handled = await handleWorkspaceRequest({
      req,
      res,
      team,
      root,
      authed,
      foreignAuth: foreignPasswordAuth(team, req, passwords),
    });
    if (handled) return;
  }
  if (!authed) {
    const authorization = req.headers.authorization;
    const basicAttempt = typeof authorization === "string" && authorization.startsWith("Basic ");
    if (basicAttempt) {
      denyBasic(team, req, res, passwords);
      return;
    }
    if (req.method === "POST") {
      send(res, 401, "text/html; charset=utf-8", renderPassword(team, teams, [], "That password did not match. Try again."));
      return;
    }
    send(res, 200, "text/html; charset=utf-8", renderPassword(team, teams));
    return;
  }
  const extra: Record<string, string> = {};
  if (req.method === "POST" && expected !== undefined) {
    extra["set-cookie"] = sessionCookie(team, expected, req);
  }
  // The container installs only trio, so a screen that imports other packages is left out.
  const main = await screenHtml(root, team).catch(() => "");
  const appHref = webApps.has(team) ? `/${team}` : undefined;
  send(res, 200, "text/html; charset=utf-8", renderWorkspace({ team, teams, screenHtml: main, ...(appHref === undefined ? {} : { appHref }) }), extra);
}

function assertDataDirWritable(dataDir: string): void {
  const fix = "Fix: the data folder " + dataDir + " must be writable. Give the portal write access to that folder, or point TRIO_DATA_DIR at a writable folder, then start the portal again.";
  try {
    mkdirSync(dataDir, { recursive: true });
  } catch {
    throw new Error(fix);
  }
  try {
    if (!statSync(dataDir).isDirectory()) throw new Error(fix);
    accessSync(dataDir, constants.W_OK | constants.X_OK);
  } catch {
    throw new Error(fix);
  }
}

function isTeamPasswords(value: PortalOptions | TeamPasswords): value is TeamPasswords {
  return asPortalOptions(value) === undefined;
}

export function start(port = 8080, options: PortalOptions | TeamPasswords | null = {}): Server {
  const given = options ?? {};
  if (isTeamPasswords(given)) return startWithTeamPasswords(port, given);
  const portal = given;
  const root = resolveRoot(portal.root);
  assertDataDirWritable(resolveDataDir(portal.dataDir, root));
  seedCharterPlaceholders(resolveDataDir(portal.dataDir, root), loadConfiguredTeams(root)[0] ?? "workspace");
  recoverInterruptedBuilds(resolveDataDir(portal.dataDir, root));
  const secretsFile = portal.secretsFile ?? (process.env.TRIO_SECRETS_FILE === "" ? undefined : process.env.TRIO_SECRETS_FILE);
  if (secretsFile !== undefined) ensureDevSecrets(root, secretsFile);
  const secrets = loadSecrets(root, secretsFile);
  const missing = missingPortalSettings({
    secretsFileSet: secretsFile !== undefined,
    devSecretsOn: process.env.TRIO_DEV_SECRETS === "1",
    secretsFileExists: secretsFile !== undefined && existsSync(secretsFile),
  });
  const session = graphicalSession(root, portal);
  if (session.settings.enabled) {
    void clientSource().catch(() => {
      console.error("Fix: the graphical chat script could not be built.");
    });
  }
  const server = createServer((req, res) => {
    void handle(req, res, root, secrets, session, missing, portal.dataDir).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : "portal failed";
      if (!res.headersSent) send(res, 500, "text/plain; charset=utf-8", message);
    });
  });
  server.listen(port, "0.0.0.0");
  return server;
}

function graphicalSession(root: string, portal: PortalOptions): GraphicalSession {
  const configFile =
    portal.configFile ??
    (existsSync(join(root, "config/base.yaml")) ? join(root, "config/base.yaml") : join(frameworkRoot, "config/base.yaml"));
  const appFile =
    portal.configFile === undefined && existsSync(join(root, "trio.config.yaml")) ? join(root, "trio.config.yaml") : undefined;
  const transitionsFile = existsSync(join(root, "config/transitions.yaml"))
    ? join(root, "config/transitions.yaml")
    : join(frameworkRoot, "config/transitions.yaml");
  const now = portal.now === undefined ? new Date() : new Date(portal.now);
  return {
    settings: readGraphicalConfig(configFile, appFile),
    fixtures: portal.graphicalFixtures === true,
    catalogModel: portal.graphicalModel === "catalog",
    now: Number.isNaN(now.getTime()) ? new Date() : now,
    transitionsFile,
  };
}

async function acceptChat(team: string, text: string): Promise<string> {
  let runtime: typeof import("@trio/runtime");
  try {
    runtime = await import("@trio/runtime");
  } catch (error) {
    const reason = error instanceof Error ? error.message : "the runtime failed to load";
    throw new Error(`Fix: install the @trio/runtime tarball. ${reason}`);
  }
  return runtime.acceptTeamChat(team, text);
}

function unauthorized(missing: readonly string[]): string {
  if (missing.length === 0) return "Unauthorized";
  return `Unauthorized. Set ${missing.join(" and ")}.`;
}

function teamAuthed(
  team: string,
  root: string,
  secrets: ReadonlyMap<string, string>,
  req: IncomingMessage,
): boolean {
  const link = linkFor(root, team);
  if (link === undefined) return false;
  const presented = bearer(req.headers.authorization);
  const cookie = cookieValue(req.headers.cookie, `trio_${team}`);
  return allowed(team, link, secrets, presented, cookie);
}

function foreignTeamAuth(team: string, root: string, secrets: ReadonlyMap<string, string>, req: IncomingMessage): boolean {
  for (const link of portalLinks(root)) {
    if (link.team === team) continue;
    if (teamAuthed(link.team, root, secrets, req)) return true;
  }
  return false;
}

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  root: string,
  secrets: ReadonlyMap<string, string>,
  session: GraphicalSession,
  missing: readonly string[],
  dataDir: string | undefined,
): Promise<void> {
  if (req.method !== "GET" && req.method !== "HEAD" && req.method !== "POST") {
    send(res, 405, "text/plain; charset=utf-8", "Method not allowed");
    return;
  }
  const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
  const teams = portalLinks(root).map((link) => link.team);
  if (path === "/favicon.ico") {
    send(res, 204, "text/plain; charset=utf-8", "");
    return;
  }
  if (path === "/health") {
    send(res, 200, "application/json; charset=utf-8", JSON.stringify({ status: "ok" }));
    return;
  }
  if (path === "/") {
    send(res, 200, "text/html; charset=utf-8", renderIndex(teams));
    return;
  }
  if (path === "/graphical/chat.js") {
    await serveScript(req, res, session);
    return;
  }
  const nestedTeam = /^\/team\/([a-z][a-z0-9-]{0,31})\/(.+)$/.exec(path);
  if (nestedTeam?.[1] !== undefined && nestedTeam[2] !== undefined && nestedTeam[2] !== "chat") {
    const teamName = nestedTeam[1];
    if (linkFor(root, teamName) === undefined) {
      send(res, 404, "text/plain; charset=utf-8", "Not found");
      return;
    }
    const handled = await handleWorkspaceRequest({
      req,
      res,
      team: teamName,
      root,
      authed: teamAuthed(teamName, root, secrets, req),
      foreignAuth: foreignTeamAuth(teamName, root, secrets, req),
      ...(dataDir === undefined ? {} : { dataDir }),
    });
    if (handled) return;
  }
  const chatTeam = /^\/team\/([a-z][a-z0-9-]{0,31})\/chat$/.exec(path)?.[1];
  if (chatTeam !== undefined) {
    if (session.settings.enabled) {
      await serveChat(req, res, root, secrets, session, chatTeam, missing);
      return;
    }
    const contentType = req.headers["content-type"] ?? "";
    if (contentType.includes("application/json")) {
      if (linkFor(root, chatTeam) === undefined) {
        send(res, 404, "text/plain; charset=utf-8", "Not found");
        return;
      }
      const handled = await handleWorkspaceRequest({
        req,
        res,
        team: chatTeam,
        root,
        authed: teamAuthed(chatTeam, root, secrets, req),
        foreignAuth: foreignTeamAuth(chatTeam, root, secrets, req),
        ...(dataDir === undefined ? {} : { dataDir }),
      });
      if (handled) return;
    }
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
      send(res, 401, "text/plain; charset=utf-8", unauthorized(missing));
      return;
    }
    try {
      const reply = await acceptChat(chatTeam, params.get("message") ?? "");
      send(res, 200, "text/html; charset=utf-8", renderPage(chatTeam, await screenHtml(root, chatTeam), teams, reply));
    } catch (error) {
      send(res, 400, "text/plain; charset=utf-8", error instanceof Error ? error.message : "Fix: the chat message was refused.");
    }
    return;
  }
  const listed = /^\/v1\/([a-z][a-z0-9-]{0,31})$/.exec(path)?.[1];
  const team = listed ?? /^\/team\/([a-z][a-z0-9-]{0,31})$/.exec(path)?.[1];
  if (team === undefined) {
    send(res, 404, "text/html; charset=utf-8", renderNotFound());
    return;
  }
  const link = linkFor(root, team);
  if (link === undefined) {
    send(res, 404, listed === undefined ? "text/html; charset=utf-8" : "text/plain; charset=utf-8", listed === undefined ? renderNotFound() : "Not found");
    return;
  }
  let presented = bearer(req.headers.authorization);
  if (req.method === "POST") {
    const body = await readBody(req);
    presented = new URLSearchParams(body).get("password") ?? presented ?? undefined;
  }
  const cookie = cookieValue(req.headers.cookie, `trio_${team}`);
  if (!allowed(team, link, secrets, presented, cookie)) {
    const authorization = req.headers.authorization;
    const basicAttempt = typeof authorization === "string" && authorization.startsWith("Basic ");
    const browserPage =
      listed === undefined && req.method !== "POST" && bearer(authorization) === undefined && !basicAttempt;
    if (!browserPage) {
      send(res, 401, listed !== undefined ? "text/plain; charset=utf-8" : "text/html; charset=utf-8", listed !== undefined ? unauthorized(missing) : renderPassword(team, teams, missing, req.method === "POST" ? "That password did not match. Try again." : ""));
      return;
    }
    send(res, 200, "text/html; charset=utf-8", renderPassword(team, teams, missing));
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
  const html = renderWorkspace({
    team,
    teams,
    screenHtml: await screenHtml(root, team),
    graphical: session.settings.enabled,
  });
  const extra: Record<string, string> = {};
  if (req.method === "POST") {
    const expected = passwordFor(link, secrets) ?? "";
    extra["set-cookie"] = sessionCookie(team, expected, req);
  }
  send(res, 200, "text/html; charset=utf-8", html, extra);
}

async function serveScript(req: IncomingMessage, res: ServerResponse, session: GraphicalSession): Promise<void> {
  if (!session.settings.enabled) {
    send(res, 404, "text/plain; charset=utf-8", "Not found");
    return;
  }
  if (req.method !== "GET" && req.method !== "HEAD") {
    send(res, 405, "text/plain; charset=utf-8", "Method not allowed");
    return;
  }
  try {
    const source = await clientSource();
    send(res, 200, "text/javascript; charset=utf-8", req.method === "HEAD" ? "" : source);
  } catch {
    send(res, 500, "text/plain; charset=utf-8", "The chat script could not be built.");
  }
}

async function serveChat(
  req: IncomingMessage,
  res: ServerResponse,
  root: string,
  secrets: ReadonlyMap<string, string>,
  session: GraphicalSession,
  team: string,
  missing: readonly string[],
): Promise<void> {
  if (!session.settings.enabled) {
    send(res, 404, "text/plain; charset=utf-8", "Not found");
    return;
  }
  if (req.method !== "POST") {
    send(res, 405, "text/plain; charset=utf-8", "Method not allowed");
    return;
  }
  const link = linkFor(root, team);
  if (link === undefined) {
    send(res, 404, "text/plain; charset=utf-8", "Not found");
    return;
  }
  const presented = bearer(req.headers.authorization);
  const cookie = cookieValue(req.headers.cookie, `trio_${team}`);
  if (!allowed(team, link, secrets, presented, cookie)) {
    send(res, 401, "application/json; charset=utf-8", JSON.stringify({ error: unauthorized(missing) }));
    return;
  }
  let raw = "";
  try {
    raw = await readBody(req, 32768);
  } catch {
    send(res, 400, "application/json; charset=utf-8", JSON.stringify({ error: "The message was too large." }));
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    send(res, 400, "application/json; charset=utf-8", JSON.stringify({ error: "The message was not JSON." }));
    return;
  }
  const tokenName = session.settings.tokenEnv;
  const token = process.env[tokenName] ?? "";
  const model = session.catalogModel ? undefined : liveModel();
  const request = {
    team,
    body: parsed,
    appRoot: root,
    transitionsFile: session.transitionsFile,
    fixtures: session.fixtures,
    now: session.now,
    token,
    tokenEnv: tokenName,
    repository: session.settings.repository,
  };
  try {
    const reply = await answerTurn(model === undefined ? request : { ...request, model });
    send(res, reply.status, "application/json; charset=utf-8", JSON.stringify(reply.body));
  } catch {
    send(res, 500, "application/json; charset=utf-8", JSON.stringify({ error: "The answer could not be built." }));
  }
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
  const pidFile = process.env.TRIO_DEV_PID_FILE;
  if (pidFile !== undefined && pidFile !== "") writeFileSync(pidFile, `${process.pid}\n`);
  const passwordFile = process.env.TRIO_TEAM_PASSWORDS_FILE;
  let server: Server;
  try {
    const passwords = process.env.TRIO_SECRETS_FILE === undefined ? loadPasswordFile(passwordFile) : undefined;
    server = passwords === undefined ? start(port) : startWithTeamPasswords(port, passwords);
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Fix: the team password file could not be read.");
    process.exit(1);
  }
  // A group kill of pnpm prints ELIFECYCLE even after /health succeeded.
  // Exiting 0 on SIGTERM lets the caller stop this process and have pnpm exit 0.
  let stopping = false;
  const stop = (): void => {
    if (stopping) return;
    stopping = true;
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 500).unref();
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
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
