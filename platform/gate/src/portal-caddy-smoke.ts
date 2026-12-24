import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import fc from "fast-check";

import { renderStack, smokeChecklist } from "../../../template/app/deploy/app-stack.mjs";
import { repoRoot } from "./repo-root.ts";

const root = repoRoot(import.meta.url);
const appStackUrl = pathToFileURL(join(root, "template/app/deploy/app-stack.mjs")).href;

export type PortalCaddySmokeSample = {
  readonly teams: readonly string[];
};

const teamNameArb = fc
  .stringMatching(/^[a-z][a-z0-9-]{0,11}[a-z0-9]$/)
  .filter((name) => !["agent", "caddy", "portal", "team"].includes(name) && !name.includes("--"));

export const portalCaddySmokeSample: fc.Arbitrary<PortalCaddySmokeSample> = fc.record({
  teams: fc.uniqueArray(teamNameArb, { minLength: 1, maxLength: 4 }),
});

function caddyMatchesTeam(caddyfile: string, team: string): boolean {
  const matcher = `@team_${team.replaceAll("-", "_")}`;
  const apiAt = caddyfile.indexOf(`handle_path /${team}/api/*`);
  const pathAt = caddyfile.indexOf(`${matcher} path /${team} /${team}/*`);
  const handleAt = caddyfile.indexOf(`handle ${matcher} {`);
  const proxyAt = caddyfile.indexOf(`reverse_proxy ${team}-web:3000`);
  return apiAt >= 0 && pathAt > apiAt && handleAt > pathAt && proxyAt > handleAt;
}

const probeCache = new Map<number, boolean>();

function smokeProbeRejectsBlankAndAcceptsHtml(teams: readonly string[]): boolean {
  const cached = probeCache.get(teams.length);
  if (cached !== undefined) return cached;
  const script = `
    import { probeDeployment, smokeProblems } from ${JSON.stringify(appStackUrl)};
    const teams = ${JSON.stringify(teams)};
    const html = "<!doctype html><html><head><title>Trio</title></head><body><main><h1>Live Portal</h1><p>Rendered HTML page for verification.</p></main></body></html>";
    const blankChecks = await probeDeployment({
      baseUrl: "http://127.0.0.1:9",
      teams,
      fetchImpl: async (url) => {
        const path = new URL(url).pathname;
        if (path === "/agent/round-trip") return { ok: true, status: 200, text: async () => JSON.stringify({ status: "ok", reply: "ready" }) };
        if (teams.some((t) => path === "/"+t+"/health" || path === "/"+t+"/api/health")) return { ok: true, status: 200, text: async () => JSON.stringify({ status: "ok" }) };
        if (teams.some((t) => path === "/team/"+t)) return { ok: true, status: 200, headers: new Headers({ "content-type": "text/html; charset=utf-8" }), text: async () => "<!doctype html><html><body><form><input name=password type=password></form></body></html>" };
        return { ok: true, status: 200, headers: new Headers({ "content-length": "0" }), text: async () => "" };
      },
    });
    const blankProblems = smokeProblems(blankChecks);
    if (!blankProblems.some((p) => p.includes("portal home"))) process.exit(2);
    for (const t of teams) if (!blankProblems.some((p) => p.includes(t + " page"))) process.exit(3);
    const okChecks = await probeDeployment({
      baseUrl: "http://127.0.0.1:9",
      teams,
      fetchImpl: async (url, init) => {
        const path = new URL(url).pathname;
        if (path === "/agent/round-trip") return { ok: true, status: 200, text: async () => JSON.stringify({ status: "ok", reply: "ready" }) };
        if (teams.some((t) => path === "/"+t+"/health" || path === "/"+t+"/api/health")) return { ok: true, status: 200, text: async () => JSON.stringify({ status: "ok" }) };
        if (teams.some((t) => path === "/team/"+t+"/workspace")) return { ok: false, status: 401, text: async () => "Unauthorized" };
        if (teams.some((t) => path === "/team/"+t)) {
          const authorization = init?.headers?.authorization ?? "";
          if (String(authorization).startsWith("Basic ")) return { ok: false, status: 401, text: async () => "Unauthorized" };
          return { ok: true, status: 200, headers: new Headers({ "content-type": "text/html; charset=utf-8" }), text: async () => "<!doctype html><html><body><form><input name=password type=password></form></body></html>" };
        }
        if (path === "/" || (init?.redirect === "follow" && teams.some((t) => path === "/"+t+"/"))) {
          return { ok: true, status: 200, headers: new Headers({ "content-type": "text/html; charset=utf-8" }), text: async () => html };
        }
        return { ok: false, status: 404, text: async () => "Not Found" };
      },
    });
    if (smokeProblems(okChecks).length !== 0) process.exit(4);
    process.stdout.write("ok");
  `;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" });
  const ok = result.status === 0 && result.stdout === "ok";
  probeCache.set(teams.length, ok);
  return ok;
}

export function portalCaddySmokeHolds(sample: PortalCaddySmokeSample): boolean {
  const rendered = renderStack({
    appName: "trio-app",
    teams: sample.teams,
    host: "13-55-44-133.sslip.io",
    region: "ap-southeast-2",
    modelId: "openai.gpt-oss-20b-1:0",
  });
  if (!rendered.compose.includes("  portal:") || !rendered.compose.includes("dockerfile: deploy/portal.Dockerfile")) return false;
  if (!rendered.compose.includes("/var/lib/trio/passwords.json:/run/trio/passwords.json:ro")) return false;
  if (!rendered.compose.includes("http://127.0.0.1:8080/health")) return false;
  if (!rendered.caddyfile.includes("reverse_proxy portal:8080")) return false;
  const checklist = smokeChecklist(sample.teams);
  if (!checklist.some((line) => line.includes("GET / for the portal home page"))) return false;
  for (const team of sample.teams) {
    if (!caddyMatchesTeam(rendered.caddyfile, team)) return false;
    if (!checklist.some((line) => line.includes(`GET /${team}/ for the ${team} page`))) return false;
    if (!checklist.some((line) => line.includes(`GET /team/${team} for the ${team} login page`))) return false;
  }
  const portalDockerfile = readFileSync(join(root, "template/app/deploy/portal.Dockerfile"), "utf8");
  if (!portalDockerfile.includes("dist/platform/portal/src/server.js")) return false;
  return smokeProbeRejectsBlankAndAcceptsHtml(sample.teams);
}

export function oldPortalCaddySmokeHolds(sample: PortalCaddySmokeSample): boolean {
  // Pre-fix Round 7 stack: Caddy only matched /<team>/* (dropping /<team>), had no portal container or / route,
  // and smoke only checked /<team>/health, /<team>/api/health, and /agent/round-trip.
  const oldCaddy = sample.teams
    .map((team) => `\thandle_path /${team}/api/* { reverse_proxy ${team}-api:3000 }\n\thandle /${team}/* { reverse_proxy ${team}-web:3000 }`)
    .join("\n");
  if (!oldCaddy.includes("reverse_proxy portal:8080")) return false;
  return sample.teams.every((team) => caddyMatchesTeam(oldCaddy, team));
}
