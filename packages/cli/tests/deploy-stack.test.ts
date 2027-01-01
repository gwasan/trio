import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { parse } from "yaml";

import { start } from "../../../platform/portal/src/server.ts";
import { createTempDir, deleteTempDir } from "../../../platform/gate/src/temp-dir.ts";
import { initWorkspace } from "../src/init.ts";
import { trioRootFrom, trioVersion } from "../src/version.ts";

const trio = trioRootFrom(import.meta.url);
const version = trioVersion(trio);
const externalTeams = ["team-a", "team-b", "team-c", "operations", "architecture", "platform-team"];

type Service = {
  readonly build?: { readonly context: string; readonly dockerfile: string };
  readonly environment?: Record<string, string>;
  readonly depends_on?: Record<string, unknown>;
};

function initWithTarballs(parent: string, extra: readonly string[]): string {
  const downloads = join(parent, "downloads");
  const dir = join(parent, "example-app");
  mkdirSync(downloads);
  for (const name of [`trio-${version}.tgz`, `trio-runtime-${version}.tgz`, `trio-gate-${version}.tgz`]) {
    writeFileSync(join(downloads, name), `${name}\n`);
  }
  const env = { ...process.env };
  delete env.TRIO_GATE_PACK;
  const status = initWorkspace(
    [dir, "--tgz-dir", downloads, "--git-url", "https://github.com/example/example-app.git", "--app", "example-app", ...extra],
    env,
    parent,
  );
  assert.equal(status, 0);
  return dir;
}

/** The same command cloud-init runs inside the node image before `docker compose up`. */
function renderStack(dir: string): { services: Record<string, Service>; caddyfile: string } {
  const result = spawnSync(process.execPath, ["deploy/render-stack.mjs"], {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, TRIO_HOST: "203-0-113-10.sslip.io", AWS_REGION: "ap-southeast-2" },
  });
  assert.equal(result.status, 0, result.stderr);
  const compose = parse(readFileSync(join(dir, "deploy/stack.compose.yaml"), "utf8")) as {
    services: Record<string, Service>;
  };
  return { services: compose.services, caddyfile: readFileSync(join(dir, "deploy/Caddyfile"), "utf8") };
}

function dockerfileProblems(composeFile: string, services: Record<string, Service>): string[] {
  const problems: string[] = [];
  for (const [name, service] of Object.entries(services)) {
    if (service.build === undefined) continue;
    const context = resolve(dirname(composeFile), service.build.context);
    const dockerfile = join(context, service.build.dockerfile);
    if (!existsSync(dockerfile)) {
      problems.push(`${name}: ${service.build.dockerfile} does not exist`);
      continue;
    }
    let tarballsCopied = false;
    for (const line of readFileSync(dockerfile, "utf8").split("\n")) {
      if (/^RUN .*\bpnpm install\b/.test(line) && existsSync(join(context, "tgz")) && !tarballsCopied) {
        problems.push(`${name}: pnpm install runs before tgz/ is copied`);
      }
      if (!line.startsWith("COPY ") || line.startsWith("COPY --from=")) continue;
      const sources = line.split(/\s+/).slice(1).filter((part) => !part.startsWith("--")).slice(0, -1);
      for (const source of sources) {
        if (new RegExp(`^${source}$`).test("tgz")) tarballsCopied = true;
        // A bracket glob such as app[s] copies nothing when the folder is absent. BuildKit accepts that.
        if (!source.includes("[") && !existsSync(join(context, source))) {
          problems.push(`${name}: COPY source ${source} does not exist`);
        }
      }
    }
  }
  return problems;
}

function upstreams(caddyfile: string): string[] {
  return [...new Set([...caddyfile.matchAll(/reverse_proxy ([a-z0-9-]+):\d+/g)].map((match) => match[1] ?? ""))].sort();
}

function localCompose(dir: string): { file: string; services: Record<string, Service> } {
  const file = join(dir, "deploy/compose.yaml");
  return { file, services: (parse(readFileSync(file, "utf8")) as { services: Record<string, Service> }).services };
}

async function portOf(server: Server): Promise<number> {
  if (!server.listening) await once(server, "listening");
  const address = server.address();
  return typeof address === "object" && address !== null ? address.port : 0;
}

test("an external-repo workspace renders no app services, and every COPY source and upstream exists", () => {
  const parent = createTempDir("trio-deploy-external-");
  try {
    const dir = initWithTarballs(parent, [
      "--teams",
      externalTeams.join(","),
      "--target-repo",
      "example-owner/example-app",
    ]);
    assert.equal(existsSync(join(dir, "apps")), false);
    assert.equal(existsSync(join(dir, "tgz", `trio-${version}.tgz`)), true);
    const stack = renderStack(dir);
    const models = (parse(readFileSync(join(dir, "trio.config.yaml"), "utf8")) as { models: string[] }).models;
    assert.deepEqual(models, ["global.zai.glm-5.3"]);
    assert.equal(stack.services.portal?.environment?.TRIO_MODEL, models[0]);
    assert.equal(stack.services.portal?.environment?.TRIO_MODELS, models.join(","));
    assert.deepEqual(Object.keys(stack.services).sort(), ["agent", "caddy", "portal"]);
    assert.equal(stack.services.portal?.environment?.TRIO_DELIVERY_MODE, "${TRIO_DELIVERY_MODE:-github}");
    assert.equal(stack.services.agent?.environment?.TRIO_DELIVERY_MODE, "${TRIO_DELIVERY_MODE:-github}");
    assert.equal(stack.services.portal?.environment?.GITHUB_TOKEN, "${GITHUB_TOKEN:-}");
    assert.equal(stack.services.agent?.environment?.GITHUB_TOKEN, "${GITHUB_TOKEN:-}");
    assert.deepEqual(upstreams(stack.caddyfile), ["agent", "portal"]);
    assert.deepEqual(Object.keys(stack.services.caddy?.depends_on ?? {}).sort(), ["agent", "portal"]);
    assert.deepEqual(dockerfileProblems(join(dir, "deploy/stack.compose.yaml"), stack.services), []);
    const local = localCompose(dir);
    assert.deepEqual(dockerfileProblems(local.file, local.services), []);
  } finally {
    deleteTempDir(parent);
  }
});

test("a workspace with local apps keeps its web and api services and copies tgz/ before pnpm install", () => {
  const parent = createTempDir("trio-deploy-local-");
  try {
    const dir = initWithTarballs(parent, ["--teams", "payments,orders"]);
    const stack = renderStack(dir);
    assert.deepEqual(Object.keys(stack.services).sort(), [
      "agent",
      "caddy",
      "orders-api",
      "orders-web",
      "payments-api",
      "payments-web",
      "portal",
    ]);
    assert.deepEqual(upstreams(stack.caddyfile), [
      "agent",
      "orders-api",
      "orders-web",
      "payments-api",
      "payments-web",
      "portal",
    ]);
    assert.equal(stack.services.portal?.environment?.TRIO_EXTERNAL_TEAMS, undefined);
    assert.equal(stack.services.portal?.environment?.TRIO_DELIVERY_MODE, "${TRIO_DELIVERY_MODE:-local}");
    assert.equal(stack.services.agent?.environment?.TRIO_DELIVERY_MODE, "${TRIO_DELIVERY_MODE:-local}");
    assert.equal(stack.services.portal?.environment?.TRIO_TARGET_ROOT, "${TRIO_TARGET_ROOT:-/opt/trio}");
    assert.deepEqual(dockerfileProblems(join(dir, "deploy/stack.compose.yaml"), stack.services), []);
    const local = localCompose(dir);
    assert.deepEqual(dockerfileProblems(local.file, local.services), []);
  } finally {
    deleteTempDir(parent);
  }
});

test("the container portal exits with a Fix line when its passwords are missing", () => {
  const parent = createTempDir("trio-deploy-settings-");
  try {
    const partial = join(parent, "partial.json");
    const empty = join(parent, "empty.json");
    writeFileSync(partial, JSON.stringify({ "team-a": "pw-team-a" }));
    writeFileSync(empty, "{}");
    const cases = [
      { file: join(parent, "absent.json"), teams: "team-a", fix: /does not exist/ },
      { file: parent, teams: "team-a", fix: /is not a file/ },
      { file: partial, teams: "team-a,team-c,operations", fix: /add a password for team-c, operations / },
      { file: empty, teams: "", fix: /set TRIO_TEAMS/ },
    ];
    for (const item of cases) {
      const result = spawnSync(process.execPath, ["--no-warnings", "--experimental-strip-types", join(trio, "platform/portal/src/server.ts")], {
        encoding: "utf8",
        env: { ...process.env, PORT: "8080", TRIO_TEAMS: item.teams, TRIO_TEAM_PASSWORDS_FILE: item.file },
        timeout: 10_000,
      });
      assert.equal(result.status, 1, `${item.file}\n${result.stdout}${result.stderr}`);
      assert.match(result.stderr, /^Fix: [^\n]+\n$/);
      assert.match(result.stderr, item.fix);
    }
  } finally {
    deleteTempDir(parent);
  }
});

test("the external-repo portal serves each team workspace, and trio deploy smoke signs in and passes", async () => {
  const parent = createTempDir("trio-deploy-smoke-");
  const servers: Server[] = [];
  try {
    const dir = initWithTarballs(parent, [
      "--teams",
      externalTeams.join(","),
      "--target-repo",
      "example-owner/example-app",
    ]);
    const environment = renderStack(dir).services.portal?.environment ?? {};
    const passwordsFile = join(parent, "passwords.json");
    writeFileSync(passwordsFile, JSON.stringify(Object.fromEntries(externalTeams.map((team) => [team, `pw-${team}`]))));
    // The container mounts the workspace at /opt/trio and the team data at /var/lib/trio.
    Object.assign(process.env, environment, {
      TRIO_TEAM_PASSWORDS_FILE: passwordsFile,
      TRIO_APP_ROOT: dir,
      TRIO_DATA_DIR: join(parent, "data"),
    });
    const { startAgent } = await import(pathToFileURL(join(dir, "deploy/agent.mjs")).href);
    const portal = start(0, Object.fromEntries(externalTeams.map((team) => [team, `pw-${team}`])));
    const agent = startAgent(0, { host: "127.0.0.1", converse: async () => "ready" }) as Server;
    const front = createServer((request, response) => {
      (request.url?.startsWith("/agent/") === true ? agent : portal).emit("request", request, response);
    });
    front.listen(0, "127.0.0.1");
    servers.push(portal, agent, front);
    await portOf(portal);
    await portOf(agent);
    const base = `http://127.0.0.1:${await portOf(front)}`;

    assert.equal((await fetch(`${base}/health`)).status, 200);
    const home = await (await fetch(`${base}/`)).text();
    for (const team of externalTeams) {
      const login = await fetch(`${base}/team/${team}`);
      assert.equal(login.status, 200, team);
      const signedIn = await fetch(`${base}/team/${team}`, {
        headers: { authorization: `Basic ${Buffer.from(`trio:pw-${team}`).toString("base64")}` },
      });
      assert.equal(signedIn.status, 200, team);
      const pages = `${home}${await login.text()}${await signedIn.text()}`;
      assert.equal(pages.includes(`href="/${team}"`), false, `${team} links to a web app that was not deployed`);
      assert.equal(pages.includes(`/${team}/api/health`), false, `${team} links to an api that was not deployed`);
    }

    const form = await fetch(`${base}/team/team-a`, { method: "POST", body: new URLSearchParams({ password: "pw-team-a" }) });
    const cookie = (form.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    assert.match(await form.text(), /src="\/team\/team-a\/workspace\.js"/);
    const turn = await fetch(`${base}/team/team-a/chat`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ bot: "chief-of-staff", message: "Add a CSV export button" }),
    });
    const asked = await turn.text();
    assert.equal(turn.status, 200, asked);
    const charter = JSON.parse(asked) as {
      messages: Array<{ blocks: Array<{ kind: string; payload: { id?: string } }> }>;
    };
    const charterCard = charter.messages.flatMap((message) => message.blocks).filter((block) => block.kind === "option-card").at(-1);
    const planned = await fetch(`${base}/team/team-a/select`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ bot: "chief-of-staff", cardId: charterCard?.payload.id, optionIds: ["skip-slot"] }),
    });
    const reply = await planned.text();
    assert.equal(planned.status, 200, reply);
    assert.match(reply, /approve-build/);
    assert.match(reply, /example-owner\/example-app/);
    const graph = await fetch(`${base}/team/team-a/graph-state`, { headers: { cookie } });
    assert.equal(graph.status, 200);
    const flow = (await graph.json()) as { team: string; graph: { nodes: { type: string; path: string }[] } };
    assert.equal(flow.team, "team-a");
    const modules = flow.graph.nodes.filter((node) => node.type !== "customer" && node.type !== "agent");
    assert.deepEqual(modules.map((node) => node.path), ["example-app"], "the graph shows the workspace folders");

    for (const team of externalTeams.filter((name) => name !== "team-a")) {
      const teamForm = await fetch(`${base}/team/${team}`, { method: "POST", body: new URLSearchParams({ password: `pw-${team}` }) });
      const teamCookie = (teamForm.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
      await teamForm.arrayBuffer();
      const teamTurn = await fetch(`${base}/team/${team}/chat`, {
        method: "POST",
        headers: { cookie: teamCookie, "content-type": "application/json" },
        body: JSON.stringify({ bot: "chief-of-staff", message: "Add a CSV export button" }),
      });
      const teamAsked = await teamTurn.text();
      assert.equal(teamTurn.status, 200, teamAsked);
      const teamCharter = JSON.parse(teamAsked) as {
        messages: Array<{ blocks: Array<{ kind: string; payload: { id?: string } }> }>;
      };
      const teamCard = teamCharter.messages.flatMap((message) => message.blocks).filter((block) => block.kind === "option-card").at(-1);
      const teamPlanned = await fetch(`${base}/team/${team}/select`, {
        method: "POST",
        headers: { cookie: teamCookie, "content-type": "application/json" },
        body: JSON.stringify({ bot: "chief-of-staff", cardId: teamCard?.payload.id, optionIds: ["skip-slot"] }),
      });
      const teamReply = await teamPlanned.text();
      assert.equal(teamPlanned.status, 200, teamReply);
      assert.match(teamReply, /approve-build/);
    }

    const smoke = spawn(process.execPath, [
      join(trio, "deploy/aws/smoke-run.mjs"),
      "--config",
      join(dir, "trio.config.yaml"),
      "--base-url",
      base,
    ]);
    let output = "";
    smoke.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
    });
    smoke.stderr.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
    });
    const [status] = (await once(smoke, "close")) as [number | null];
    assert.equal(status, 0, output);
    assert.match(output, /pass: portal health ok/);
    for (const team of externalTeams) {
      assert.match(output, new RegExp(`pass: ${team} login ok`));
      assert.match(output, new RegExp(`pass: ${team} login basic ok`));
      assert.match(output, new RegExp(`pass: ${team} workspace ok`));
      assert.match(output, new RegExp(`pass: ${team} dry-run chat plan ok`));
    }
    assert.doesNotMatch(output, / api | web |\/api\/health/);
  } finally {
    for (const server of servers) {
      server.close();
      server.closeAllConnections();
    }
    deleteTempDir(parent);
  }
});
