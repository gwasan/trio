import { existsSync } from "node:fs";
import { join } from "node:path";

import { caddyImage } from "./images.mjs";
import { redact } from "./bedrock.mjs";

const teamName = /^[a-z][a-z0-9-]{0,31}$/;
const reserved = new Set(["agent", "caddy", "portal", "team"]);
const dnsName =
  /^[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?)+$/;
const regionName = /^[a-z]{2}-[a-z]+-[0-9]$/;
const modelPattern = /^[a-z0-9][a-z0-9._:-]{0,127}$/;
const appNamePattern = /^[a-z][a-z0-9-]{0,31}$/;

function fail(message) {
  throw new Error(message.startsWith("Fix:") ? message : `Fix: ${message}`);
}

function unquote(raw) {
  const value = raw.trim();
  if (
    (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
    (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
  ) {
    return value.slice(1, -1);
  }
  return value;
}

export function sshCidrProblem(value) {
  if (value === "") return undefined;
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(value);
  if (!match) return "Fix: ssh_cidr must be empty or an IPv4 CIDR other than 0.0.0.0/0.";
  const rawOctets = match.slice(1, 5);
  const prefixText = match[5] ?? "";
  if (rawOctets.some((part) => part.length > 1 && part.startsWith("0")) || (prefixText.length > 1 && prefixText.startsWith("0"))) {
    return "Fix: ssh_cidr must be a valid IPv4 CIDR.";
  }
  const octets = rawOctets.map((part) => Number(part));
  const prefix = Number(prefixText);
  if (octets.some((part) => part > 255) || prefix > 32) return "Fix: ssh_cidr must be a valid IPv4 CIDR.";
  if (value === "0.0.0.0/0") return "Fix: ssh_cidr must not be 0.0.0.0/0. Leave it empty to keep SSH closed.";
  const ip = octets.reduce((acc, part) => ((acc << 8) + part) >>> 0, 0);
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  if ((ip & (~mask >>> 0)) !== 0) return "Fix: ssh_cidr must be a network address.";
  return undefined;
}

export function shapeProblems(config) {
  const problems = [];
  if (config.instance_type !== "t4g.medium") {
    problems.push(
      "Fix: instance_type must be t4g.medium so the deploy stays inside the existing trio-monthly-50usd budget.",
    );
  }
  if (config.architecture !== "arm64") {
    problems.push("Fix: architecture must be arm64 for the t4g.medium instance.");
  }
  if (config.root_volume_gb !== 30) {
    problems.push("Fix: root_volume_gb must stay 30. The deploy adds no disk beyond that volume.");
  }
  if (config.budget_enabled === true) {
    problems.push(
      "Fix: set aws.budget_enabled to false. The account already has trio-monthly-50usd, and this deploy must not create another budget.",
    );
  }
  return problems;
}

export function readStackInputs(text) {
  let section = "";
  let appName = "";
  let region = "";
  const aws = {};
  const teams = [];
  const models = [];
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === "" || line.trim().startsWith("#")) continue;
    if (!line.startsWith(" ") && !line.startsWith("\t")) {
      const top = /^([A-Za-z0-9_]+):\s*(.*)$/.exec(line);
      section = top?.[1] ?? "";
      const value = top?.[2] ?? "";
      if (section === "app") appName = unquote(value);
      if (section === "region") region = unquote(value);
      continue;
    }
    if (section === "aws") {
      const field = /^\s+([a-z_]+):\s*(.*)$/.exec(line);
      if (field?.[1] !== undefined) aws[field[1]] = unquote(field[2] ?? "");
    }
    const item = /^\s+-\s+(.+?)\s*$/.exec(line);
    if (item?.[1] === undefined) continue;
    if (section === "teams") teams.push(unquote(item[1]));
    if (section === "models") models.push(unquote(item[1]));
  }
  return {
    appName,
    region,
    acme: aws.acme_email ?? "",
    teams,
    models,
    instanceType: aws.instance_type ?? "",
    architecture: aws.architecture ?? "",
    rootVolumeGb: Number(aws.root_volume_gb),
    budgetEnabled: aws.budget_enabled === "true",
    sshCidr: aws.ssh_cidr ?? "",
  };
}

export function bootComposeFile(paths) {
  const present = new Set(paths);
  if (present.has("deploy/render-stack.mjs")) return "deploy/stack.compose.yaml";
  if (present.has("deploy/aws/compose.yaml")) return "deploy/aws/compose.yaml";
  return "deploy/compose.yaml";
}

function assertTeam(name) {
  if (!teamName.test(name) || reserved.has(name)) {
    fail(`team ${name} must be a lowercase name and must not be agent or caddy.`);
  }
}

export function nextConfigSource(team, basePath) {
  assertTeam(team);
  if (basePath !== "" && basePath !== `/${team}`) {
    fail("BASE_PATH must be empty or /<team>.");
  }
  const fields = ["reactStrictMode: true", "agentRules: false", "experimental: { agentUpgrade: false }"];
  if (basePath !== "") fields.push(`basePath: ${JSON.stringify(basePath)}`);
  return `const nextConfig = { ${fields.join(", ")} };\nexport default nextConfig;\n`;
}

/** Teams with source under apps/. A --target-repo team has none, so nothing can be built for it. */
export function localAppTeams(root, teams) {
  return teams.filter((team) => ["web", "api"].some((area) => existsSync(join(root, "apps", team, area))));
}

function healthcheck(url) {
  return `    healthcheck:
      test:
        [
          "CMD",
          "node",
          "-e",
          "fetch('${url}').then((response) => process.exit(response.ok ? 0 : 1)).catch(() => process.exit(1))",
        ]
      interval: 10s
      timeout: 5s
      retries: 30
      start_period: 20s`;
}

export function renderStack({
  appName,
  teams,
  appTeams = teams,
  host,
  region,
  modelId: model,
  modelIds,
  acme = "",
  githubDelivery = false,
}) {
  if (!appNamePattern.test(appName)) fail("app must be a lowercase name.");
  if (!Array.isArray(teams) || teams.length === 0) fail("teams must list at least one team. Add a team before deploying.");
  const seen = new Set();
  for (const team of teams) {
    assertTeam(team);
    if (seen.has(team)) fail(`teams lists ${team} more than once.`);
    seen.add(team);
  }
  if (!dnsName.test(host)) fail("hostname must be a DNS name.");
  if (!regionName.test(region)) fail("region must look like ap-southeast-2.");
  const models = (Array.isArray(modelIds) ? modelIds : []).filter((id) => typeof id === "string" && modelPattern.test(id));
  const primary = modelPattern.test(model) ? model : (models[0] ?? "");
  if (!modelPattern.test(primary)) fail("the model id must be a Bedrock model id.");
  const listed = models.length === 0 ? [primary] : models.includes(primary) ? models : [primary, ...models];
  if (acme !== "" && !/^[^\s@{}]+@[^\s@{}]+$/.test(acme)) fail("acme email must be a single address.");

  const local = teams.filter((team) => appTeams.includes(team));
  const external = teams.filter((team) => !appTeams.includes(team));
  const deliveryDefault = githubDelivery === true || external.length > 0 ? "github" : "local";

  const blocks = [`name: ${appName}`, "", "services:"];
  for (const team of local) {
    blocks.push(
      `  ${team}-web:`,
      "    build:",
      "      context: ..",
      "      dockerfile: deploy/web.Dockerfile",
      "      args:",
      `        TEAM: ${team}`,
      `        BASE_PATH: /${team}`,
      "    environment:",
      '      PORT: "3000"',
      "      HOSTNAME: 0.0.0.0",
      `      TEAM: ${team}`,
      "    restart: unless-stopped",
      healthcheck(`http://127.0.0.1:3000/${team}/health`),
      `  ${team}-api:`,
      "    build:",
      "      context: ..",
      "      dockerfile: deploy/api.Dockerfile",
      "      args:",
      `        TEAM: ${team}`,
      "    environment:",
      '      PORT: "3000"',
      `      TEAM: ${team}`,
      "    restart: unless-stopped",
      healthcheck("http://127.0.0.1:3000/health"),
    );
  }
  blocks.push(
    "  portal:",
    "    build:",
    "      context: ..",
    "      dockerfile: deploy/portal.Dockerfile",
    "    environment:",
    '      PORT: "8080"',
    `      TRIO_APP: ${appName}`,
    `      TRIO_TEAMS: ${teams.join(",")}`,
    ...(external.length > 0 ? [`      TRIO_EXTERNAL_TEAMS: ${external.join(",")}`] : []),
    "      TRIO_TEAM_PASSWORDS_FILE: /run/trio/passwords.json",
    "      TRIO_APP_ROOT: /opt/trio",
    "      TRIO_DATA_DIR: /var/lib/trio",
    "      TRIO_PROVIDER: bedrock",
    "      TRIO_BUILDER_DRIVER: opencode",
    `      AWS_REGION: ${region}`,
    `      AWS_DEFAULT_REGION: ${region}`,
    `      TRIO_MODEL: ${primary}`,
    `      TRIO_MODELS: ${listed.join(",")}`,
    "      GITHUB_TOKEN: ${GITHUB_TOKEN:-}",
    `      TRIO_DELIVERY_MODE: \${TRIO_DELIVERY_MODE:-${deliveryDefault}}`,
    // An external team's code is not in the workspace, so the workspace is not its target.
    ...(external.length > 0 ? [] : ["      TRIO_TARGET_ROOT: ${TRIO_TARGET_ROOT:-/opt/trio}"]),
    "    volumes:",
    "      - /var/lib/trio/passwords.json:/run/trio/passwords.json:ro",
    "      - /var/lib/trio:/var/lib/trio",
    "      - /opt/trio:/opt/trio:ro",
    "    restart: unless-stopped",
    healthcheck("http://127.0.0.1:8080/health"),
    "  agent:",
    "    build:",
    "      context: .",
    "      dockerfile: agent.Dockerfile",
    "    environment:",
    '      PORT: "8090"',
    `      AWS_REGION: ${region}`,
    `      AWS_DEFAULT_REGION: ${region}`,
    "      TRIO_PROVIDER: bedrock",
    `      TRIO_MODEL: ${primary}`,
    `      TRIO_MODELS: ${listed.join(",")}`,
    "      GITHUB_TOKEN: ${GITHUB_TOKEN:-}",
    `      TRIO_DELIVERY_MODE: \${TRIO_DELIVERY_MODE:-${deliveryDefault}}`,
    "      TRIO_TARGET_ROOT: ${TRIO_TARGET_ROOT:-/opt/trio}",
    "      PNPM_STORE_DIR: /home/node/.cache/packages/pnpm-store",
    "      npm_config_store_dir: /home/node/.cache/packages/pnpm-store",
    "      npm_config_cache: /home/node/.cache/packages/npm",
    "    volumes:",
    "      - /opt/trio:/opt/trio",
    "      - package-cache:/home/node/.cache/packages",
    "    restart: unless-stopped",
    healthcheck("http://127.0.0.1:8090/health"),
    "  caddy:",
    `    image: ${caddyImage}`,
    "    ports:",
    '      - "80:80"',
    '      - "443:443"',
    "    volumes:",
    "      - ./Caddyfile:/etc/caddy/Caddyfile:ro",
    "      - caddy-data:/data",
    "      - caddy-config:/config",
    "    depends_on:",
  );
  for (const team of local) {
    blocks.push(`      ${team}-web:`, "        condition: service_healthy", `      ${team}-api:`, "        condition: service_healthy");
  }
  blocks.push("      portal:", "        condition: service_healthy", "      agent:", "        condition: service_healthy", "    restart: unless-stopped", "", "volumes:", "  caddy-data:", "  caddy-config:", "  package-cache:", "");

  const caddy = [];
  if (acme !== "") caddy.push("{", `\temail ${acme}`, "}", "");
  caddy.push(`${host} {`, "\thandle /agent/* {", "\t\treverse_proxy agent:8090", "\t}");
  for (const team of local) {
    const matcher = `@team_${team.replaceAll("-", "_")}`;
    caddy.push(
      `\thandle_path /${team}/api/* {`,
      `\t\treverse_proxy ${team}-api:3000`,
      "\t}",
      `\t${matcher} path /${team} /${team}/*`,
      `\thandle ${matcher} {`,
      `\t\treverse_proxy ${team}-web:3000`,
      "\t}",
    );
  }
  caddy.push("\thandle {", "\t\treverse_proxy portal:8080", "\t}", "}", "");
  return { compose: `${blocks.join("\n")}\n`, caddyfile: `${caddy.join("\n")}\n` };
}

export function smokeChecklist(teams, appTeams = teams, passwords = {}) {
  const lines = ["Smoke checks:", "GET / for the portal home page (HTML)"];
  if (teams.some((team) => !appTeams.includes(team))) lines.push("GET /health for the portal");
  for (const team of teams) {
    if (appTeams.includes(team)) {
      lines.push(`GET /${team}/health for the ${team} web`);
      lines.push(`GET /${team}/api/health for the ${team} api`);
      lines.push(`GET /${team}/ for the ${team} page (HTML)`);
    }
    lines.push(`GET /team/${team} for the ${team} login page (HTTP 200)`);
    lines.push(`GET /team/${team} with Basic Auth for the ${team} login gate (HTTP 401)`);
    lines.push(
      Object.hasOwn(passwords, team)
        ? `GET /team/${team}/workspace signed in for the ${team} workspace (HTTP 200)`
        : `GET /team/${team}/workspace signed out for the ${team} workspace gate (HTTP 401)`,
    );
    if (Object.hasOwn(passwords, team)) lines.push(`POST /team/${team}/smoke-chat signed in for the ${team} dry-run chat plan (HTTP 200)`);
  }
  lines.push("POST /agent/round-trip for one Bedrock round trip through the instance role");
  return lines;
}

async function readJsonMessage(response) {
  const raw = await response.text();
  try {
    const parsed = JSON.parse(raw);
    if (typeof parsed?.message !== "string" || !parsed.message.startsWith("Fix:")) return "";
    const cleaned = redact(parsed.message);
    if (cleaned !== parsed.message) return "";
    return cleaned.slice(0, 200);
  } catch {
    return "";
  }
}

function requestOptions(timeoutMs, redirect = "manual") {
  if (timeoutMs === undefined) return { redirect };
  return { redirect, signal: AbortSignal.timeout(timeoutMs) };
}

function requestFailure(error) {
  if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) return "timed out";
  const cause = error instanceof Error ? error.cause : undefined;
  const code = typeof cause === "object" && cause !== null && "code" in cause ? String(cause.code) : "";
  const causeMessage = typeof cause === "object" && cause !== null && "message" in cause ? String(cause.message) : "";
  const message = `${error instanceof Error ? error.message : ""} ${causeMessage}`;
  if (message.includes("before secure TLS connection was established")) return "TLS error";
  if (code === "ECONNREFUSED") return "connection refused";
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") return "host not found";
  if (code.includes("CERT") || code.startsWith("ERR_TLS") || code === "UNABLE_TO_VERIFY_LEAF_SIGNATURE") return "TLS error";
  return "request failed";
}

async function probeOne(url, label, fetchImpl, timeoutMs) {
  try {
    const response = await fetchImpl(url, requestOptions(timeoutMs));
    if (response.status >= 300 && response.status < 400) return { label, ok: false, detail: `HTTP ${response.status}` };
    if (!response.ok) {
      const message = await readJsonMessage(response);
      return { label, ok: false, detail: message === "" ? `HTTP ${response.status}` : `HTTP ${response.status}: ${message}` };
    }
    let parsed;
    try {
      parsed = JSON.parse(await response.text());
    } catch {
      return { label, ok: false, detail: "health was not JSON" };
    }
    if (parsed?.status !== "ok") return { label, ok: false, detail: "health status was not ok" };
    return { label, ok: true, detail: "ok" };
  } catch (error) {
    return { label, ok: false, detail: requestFailure(error) };
  }
}

async function probeHtmlPage(url, label, fetchImpl, timeoutMs) {
  try {
    const response = await fetchImpl(url, requestOptions(timeoutMs, "follow"));
    if (!response.ok) return { label, ok: false, detail: `HTTP ${response.status}` };
    const contentType = response.headers?.get?.("content-type") ?? "";
    const body = await response.text();
    if (!contentType.toLowerCase().includes("text/html")) {
      return { label, ok: false, detail: "expected text/html" };
    }
    if (body.trim().length === 0) {
      return { label, ok: false, detail: "empty HTML body" };
    }
    if (body.length <= 100 || (!/<html\b/i.test(body) && !/<!doctype\s+html/i.test(body))) {
      return { label, ok: false, detail: "HTML body too short or missing document" };
    }
    return { label, ok: true, detail: "ok" };
  } catch (error) {
    return { label, ok: false, detail: requestFailure(error) };
  }
}

async function probeLoginGate(url, team, fetchImpl, timeoutMs) {
  const pageLabel = `${team} login`;
  const basicLabel = `${team} login basic`;
  try {
    const page = await fetchImpl(url, requestOptions(timeoutMs, "manual"));
    if (page.status !== 200) {
      return [
        { label: pageLabel, ok: false, detail: `HTTP ${page.status} (expected 200)` },
        { label: basicLabel, ok: false, detail: "login page did not load" },
      ];
    }
    const html = await page.text();
    if (!/<form\b/i.test(html) || !/password/i.test(html)) {
      return [
        { label: pageLabel, ok: false, detail: "login page missing the password form" },
        { label: basicLabel, ok: false, detail: "login page did not load" },
      ];
    }
    const basic = await fetchImpl(url, {
      ...requestOptions(timeoutMs, "manual"),
      headers: { authorization: "Basic dHJpbzp3cm9uZw==" },
    });
    return [
      { label: pageLabel, ok: true, detail: "ok" },
      basic.status === 401
        ? { label: basicLabel, ok: true, detail: "ok" }
        : { label: basicLabel, ok: false, detail: `HTTP ${basic.status} (expected 401)` },
    ];
  } catch (error) {
    const detail = requestFailure(error);
    return [
      { label: pageLabel, ok: false, detail },
      { label: basicLabel, ok: false, detail },
    ];
  }
}

/** A login-only portal has no workspace route, so it fails here whether or not smoke can sign in. */
async function probeWorkspace(url, team, password, fetchImpl, timeoutMs) {
  const signedIn = password !== undefined;
  const label = signedIn ? `${team} workspace` : `${team} workspace gate`;
  const expected = signedIn ? 200 : 401;
  try {
    const response = await fetchImpl(url, {
      ...requestOptions(timeoutMs, "manual"),
      ...(signedIn ? { headers: { authorization: `Basic ${Buffer.from(`${team}:${password}`).toString("base64")}` } } : {}),
    });
    if (response.status !== expected) return { label, ok: false, detail: `HTTP ${response.status} (expected ${expected})` };
    if (!signedIn) return { label, ok: true, detail: "ok" };
    let parsed;
    try {
      parsed = JSON.parse(await response.text());
    } catch {
      return { label, ok: false, detail: "workspace was not JSON" };
    }
    if (parsed?.team !== team || !Array.isArray(parsed.bots)) return { label, ok: false, detail: "workspace has no team bots" };
    return { label, ok: true, detail: "ok" };
  } catch (error) {
    return { label, ok: false, detail: requestFailure(error) };
  }
}

async function probeRoundTrip(url, fetchImpl, message, timeoutMs) {
  const label = "agent round trip";
  try {
    const response = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message }),
      ...requestOptions(timeoutMs),
    });
    if (!response.ok) {
      const note = await readJsonMessage(response);
      return { label, ok: false, detail: note === "" ? `HTTP ${response.status}` : `HTTP ${response.status}: ${note}` };
    }
    let parsed;
    try {
      parsed = JSON.parse(await response.text());
    } catch {
      return { label, ok: false, detail: "round trip was not JSON" };
    }
    if (parsed?.status !== "ok" || typeof parsed.reply !== "string" || parsed.reply.trim() === "") {
      return { label, ok: false, detail: "round trip returned no reply" };
    }
    if (redact(parsed.reply) !== parsed.reply) {
      return { label, ok: false, detail: "round trip echoed a credential" };
    }
    return { label, ok: true, detail: "ok" };
  } catch (error) {
    return { label, ok: false, detail: requestFailure(error) };
  }
}

async function probeSmokeChat(url, team, password, fetchImpl, timeoutMs) {
  const label = team + " dry-run chat plan";
  try {
    const response = await fetchImpl(url, {
      ...requestOptions(timeoutMs, "manual"),
      method: "POST",
      headers: {
        authorization: "Basic " + Buffer.from(team + ":" + password).toString("base64"),
        "content-type": "application/json",
      },
      body: JSON.stringify({ bot: "chief-of-staff", message: "Plan the product shell and the pages for every team." }),
    });
    if (response.status !== 200) return { label, ok: false, detail: "HTTP " + String(response.status) + " (expected 200)" };
    let parsed;
    try {
      parsed = JSON.parse(await response.text());
    } catch {
      return { label, ok: false, detail: "response was not JSON" };
    }
    if (parsed === null || typeof parsed !== "object" || parsed.failed === true) return { label, ok: false, detail: "chief-of-staff dry-run failed" };
    if (parsed.plan !== true && !(parsed.charter === true && parsed.replied === true)) return { label, ok: false, detail: "no chief-of-staff plan reply" };
    return { label, ok: true, detail: "ok" };
  } catch (error) {
    return { label, ok: false, detail: requestFailure(error) };
  }
}

export async function probeDeployment({
  baseUrl,
  teams,
  appTeams = teams,
  passwords = {},
  fetchImpl,
  message = "Reply with the word ready.",
  timeoutMs,
  onCheck,
}) {
  const base = baseUrl.replace(/\/$/, "");
  const checks = [];
  const record = (check) => {
    checks.push(check);
    if (onCheck !== undefined) onCheck(check);
  };
  record(await probeHtmlPage(`${base}/`, "portal home", fetchImpl, timeoutMs));
  if (teams.some((team) => !appTeams.includes(team))) {
    record(await probeOne(`${base}/health`, "portal health", fetchImpl, timeoutMs));
  }
  for (const team of teams) {
    if (appTeams.includes(team)) {
      record(await probeOne(`${base}/${team}/health`, `${team} web`, fetchImpl, timeoutMs));
      record(await probeOne(`${base}/${team}/api/health`, `${team} api`, fetchImpl, timeoutMs));
      record(await probeHtmlPage(`${base}/${team}/`, `${team} page`, fetchImpl, timeoutMs));
    }
    for (const check of await probeLoginGate(`${base}/team/${team}`, team, fetchImpl, timeoutMs)) record(check);
    const password = Object.hasOwn(passwords, team) ? passwords[team] : undefined;
    record(await probeWorkspace(`${base}/team/${team}/workspace`, team, password, fetchImpl, timeoutMs));

    if (password !== undefined) record(await probeSmokeChat(`${base}/team/${team}/smoke-chat`, team, password, fetchImpl, timeoutMs));
  }
  record(await probeRoundTrip(`${base}/agent/round-trip`, fetchImpl, message, timeoutMs));
  return checks;
}

export function smokeProblems(checks) {
  return checks.filter((check) => !check.ok).map((check) => `Fix: ${check.label} failed. ${check.detail}`);
}
