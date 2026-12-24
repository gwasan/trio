import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";

const teamPattern = /^[a-z][a-z0-9-]{0,31}$/;

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function sameSecret(left, right) {
  if (typeof left !== "string" || typeof right !== "string" || left === "" || right === "") return false;
  const a = createHash("sha256").update(left, "utf8").digest();
  const b = createHash("sha256").update(right, "utf8").digest();
  return timingSafeEqual(a, b);
}

function sessionToken(team, password) {
  return createHmac("sha256", password).update(team, "utf8").digest("hex");
}

function basicPassword(header) {
  const value = Array.isArray(header) ? header[0] : header;
  if (typeof value !== "string" || !value.startsWith("Basic ")) return null;
  const decoded = Buffer.from(value.slice("Basic ".length), "base64").toString("utf8");
  const split = decoded.indexOf(":");
  if (split < 0) return null;
  return decoded.slice(split + 1);
}

function cookieValue(header, name) {
  if (typeof header !== "string") return null;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return null;
}

function readBody(req, limit = 2048) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

export function loadPasswords(filePath) {
  if (typeof filePath !== "string" || filePath === "" || !existsSync(filePath)) {
    throw new Error("Fix: TRIO_TEAM_PASSWORDS_FILE does not exist.");
  }
  if (!statSync(filePath).isFile()) {
    throw new Error("Fix: TRIO_TEAM_PASSWORDS_FILE is not a file. Docker makes a directory when the host file is missing.");
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    throw new Error("Fix: TRIO_TEAM_PASSWORDS_FILE must be valid JSON.");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("Fix: TRIO_TEAM_PASSWORDS_FILE must be a JSON object of team names to passwords.");
  }
  const out = {};
  for (const [team, password] of Object.entries(parsed)) {
    if (!teamPattern.test(team)) throw new Error(`Fix: ${team} is not a valid team name.`);
    if (typeof password !== "string" || password === "") {
      throw new Error(`Fix: password for ${team} must be a non-empty string.`);
    }
    out[team] = password;
  }
  return out;
}

function teamHome(team, external) {
  return external.has(team) ? `/team/${escapeHtml(team)}` : `/${escapeHtml(team)}`;
}

function layout(title, appName, teams, external, body) {
  const nav = teams
    .map((name) => `<li><a href="${teamHome(name, external)}">${escapeHtml(name)}</a></li>`)
    .join("");
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)}</title>
  <style>
    body { font-family: Georgia, serif; margin: 0; color: #1c1917; background: #faf7f2; }
    header, main { padding: 1.25rem 1.5rem; }
    header { background: #1c1917; color: #faf7f2; }
    header a { color: #faf7f2; }
    nav ul { display: flex; flex-wrap: wrap; gap: 1rem; padding: 0; list-style: none; margin: 0.5rem 0 0; }
    ul.teams { list-style: none; padding: 0; display: grid; gap: 0.75rem; max-width: 36rem; }
    ul.teams li { background: white; border: 1px solid #e7e5e4; padding: 0.75rem 1rem; display: flex; justify-content: space-between; align-items: center; }
    .links { display: flex; gap: 1rem; }
    form { display: grid; gap: 0.5rem; max-width: 20rem; }
    input, button { font: inherit; padding: 0.4rem 0.6rem; }
  </style>
</head>
<body>
  <header>
    <p><a href="/">${escapeHtml(appName)}</a></p>
    <nav aria-label="Teams"><ul>${nav}</ul></nav>
  </header>
  <main>${body}</main>
</body>
</html>`;
}

function renderIndex(appName, teams, external) {
  const items = teams
    .map((team) => {
      const app = external.has(team) ? "" : `<a href="/${escapeHtml(team)}">Open app</a>`;
      return `<li><strong>${escapeHtml(team)}</strong><span class="links">${app}<a href="/team/${escapeHtml(team)}">Team login</a></span></li>`;
    })
    .join("");
  const intro = teams.every((team) => external.has(team))
    ? "Choose a team to sign in to its team portal."
    : "Choose a team to open its web app or sign in to its team portal.";
  return layout(`${appName} portal`, appName, teams, external, `<h1>Teams</h1><p>${intro}</p><ul class="teams">${items}</ul>`);
}

function renderLogin(appName, team, teams, external) {
  return layout(
    `${team} login`,
    appName,
    teams,
    external,
    `<h1>${escapeHtml(team)} team login</h1><p>Enter the team password to open the ${escapeHtml(team)} portal.</p><form method="post" action="/team/${escapeHtml(team)}"><label for="password">Password</label><input id="password" name="password" type="password" autocomplete="current-password" required><button type="submit">Sign in</button></form>`,
  );
}

function renderTeam(appName, team, teams, external) {
  const app = external.has(team)
    ? ""
    : `<li><a href="/${escapeHtml(team)}">Open ${escapeHtml(team)} web app</a></li><li><a href="/${escapeHtml(team)}/api/health">Check ${escapeHtml(team)} API health</a></li>`;
  return layout(
    `${team} team`,
    appName,
    teams,
    external,
    `<h1>${escapeHtml(team)}</h1><p>Signed in to ${escapeHtml(team)}.</p><ul>${app}<li><a href="/">Back to all teams</a></li></ul>`,
  );
}

function send(res, status, contentType, body, extra = {}) {
  res.writeHead(status, { "content-type": contentType, "cache-control": "no-store", ...extra });
  res.end(body);
}

export function startPortal(port = 8080, options = {}) {
  const appName = options.appName || process.env.TRIO_APP || "trio";
  const passwords =
    options.passwords ?? loadPasswords(options.passwordsFile ?? process.env.TRIO_TEAM_PASSWORDS_FILE ?? "/run/trio/passwords.json");
  const configuredTeams =
    options.teams ??
    (process.env.TRIO_TEAMS
      ? process.env.TRIO_TEAMS.split(",").map((part) => part.trim()).filter(Boolean)
      : Object.keys(passwords));
  const teams = configuredTeams.length > 0 ? configuredTeams : Object.keys(passwords);
  if (teams.length === 0) throw new Error("Fix: set TRIO_TEAMS or add a team to TRIO_TEAM_PASSWORDS_FILE.");
  const unset = teams.filter((team) => !Object.hasOwn(passwords, team));
  if (unset.length > 0) throw new Error(`Fix: add a password for ${unset.join(", ")} to TRIO_TEAM_PASSWORDS_FILE.`);
  const external = new Set((process.env.TRIO_EXTERNAL_TEAMS ?? "").split(",").map((part) => part.trim()).filter(Boolean));

  const server = createServer((req, res) => {
    void (async () => {
      const method = req.method ?? "GET";
      if (method !== "GET" && method !== "HEAD" && method !== "POST") {
        send(res, 405, "text/plain; charset=utf-8", "Method not allowed");
        return;
      }
      const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      if (pathname === "/health") {
        send(res, 200, "application/json; charset=utf-8", JSON.stringify({ status: "ok", role: "portal" }));
        return;
      }
      if (pathname === "/") {
        send(res, 200, "text/html; charset=utf-8", renderIndex(appName, teams, external));
        return;
      }
      const match = /^\/team\/([a-z][a-z0-9-]{0,31})$/.exec(pathname);
      const team = match?.[1];
      if (team === undefined || !Object.prototype.hasOwnProperty.call(passwords, team)) {
        send(res, 404, "text/plain; charset=utf-8", "Not found");
        return;
      }
      const expected = passwords[team];
      let presented = basicPassword(req.headers.authorization);
      if (method === "POST") {
        const body = await readBody(req);
        const formPassword = new URLSearchParams(body).get("password");
        if (formPassword !== null && formPassword !== "") presented = formPassword;
      }
      const cookie = cookieValue(req.headers.cookie, `trio_${team}`);
      const authed =
        sameSecret(expected, presented) || sameSecret(sessionToken(team, expected), cookie);
      if (!authed) {
        const authorization = req.headers.authorization;
        const basicAttempt = typeof authorization === "string" && authorization.startsWith("Basic ");
        if (basicAttempt || method === "POST") {
          send(res, 401, basicAttempt ? "text/plain; charset=utf-8" : "text/html; charset=utf-8", basicAttempt ? "Unauthorized" : renderLogin(appName, team, teams, external), {
            "www-authenticate": 'Basic realm="trio"',
          });
          return;
        }
        send(res, 200, "text/html; charset=utf-8", renderLogin(appName, team, teams, external));
        return;
      }
      const extra = {};
      if (method === "POST") {
        extra["set-cookie"] = `trio_${team}=${sessionToken(team, expected)}; HttpOnly; SameSite=Lax; Path=/`;
      }
      send(res, 200, "text/html; charset=utf-8", renderTeam(appName, team, teams, external), extra);
    })().catch(() => {
      if (!res.headersSent) send(res, 500, "text/plain; charset=utf-8", "Portal error");
    });
  });

  server.listen(port, options.host ?? "0.0.0.0");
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
  const port = Number(process.env.PORT ?? "8080");
  let server;
  try {
    server = startPortal(Number.isInteger(port) && port > 0 ? port : 8080);
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Fix: the portal could not start.");
    process.exit(1);
  }
  const stop = () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 500).unref();
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}
