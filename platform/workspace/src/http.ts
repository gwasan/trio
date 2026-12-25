import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname } from "node:path";

import { openTeamStore } from "../../team-store/src/index.ts";
import { workspaceClientSource } from "./client.ts";
import { loadConfiguredTeams, loadTargetRepos, resolveDataDir, resolveTargetRoot } from "./config.ts";
import { handleChat, handleSelect, saveGraphUi, snapshot, type EngineContext } from "./engine.ts";
import { createWorkspaceProvider } from "./provider.ts";
import { chatRequestSchema, selectRequestSchema } from "./schema.ts";

const listeners = new Map<string, Set<ServerResponse>>();

function send(res: ServerResponse, status: number, type: string, body: string): void {
  res.writeHead(status, { "content-type": type, "cache-control": "no-store" });
  res.end(body);
}

function readBody(req: IncomingMessage, limit = 32768): Promise<string> {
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

function contextFor(team: string, root: string, dataDir: string | undefined): EngineContext {
  const repos = loadTargetRepos(root, team);
  const store = openTeamStore({ team, dataDir: resolveDataDir(dataDir, root) });
  const targetRoot = resolveTargetRoot(team, repos, root, dirname(store.file));
  const provider = createWorkspaceProvider();
  const qaUrls = [
    ...(process.env.TRIO_QA_BASE_URL === undefined || process.env.TRIO_QA_BASE_URL === ""
      ? []
      : [process.env.TRIO_QA_BASE_URL]),
    ...repos.flatMap((repo) => (repo.deployUrl === undefined ? [] : [repo.deployUrl])),
  ];
  return {
    team,
    store,
    targetRepos: repos,
    teams: loadConfiguredTeams(root),
    configRoot: root,
    ...(targetRoot === undefined ? {} : { targetRoot }),
    qaUrls,
    ...(provider === undefined ? {} : { provider }),
    actor: team,
    onProgress: () => notify(team),
  };
}

function notify(team: string): void {
  const group = listeners.get(team);
  if (group === undefined) return;
  for (const res of group) {
    res.write(`data: refresh\n\n`);
  }
}

export async function handleWorkspaceRequest(input: {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly team: string;
  readonly root: string;
  readonly dataDir?: string;
  readonly authed: boolean;
  readonly foreignAuth: boolean;
}): Promise<boolean> {
  const path = new URL(input.req.url ?? "/", "http://127.0.0.1").pathname;
  const prefix = `/team/${input.team}`;
  if (!path.startsWith(`${prefix}/`) && path !== prefix) return false;
  const rest = path.slice(prefix.length) || "/";
  if (rest === "/" || rest === "") return false;

  if (!input.authed) {
    send(input.res, input.foreignAuth ? 403 : 401, "application/json; charset=utf-8", JSON.stringify({ error: "Unauthorized" }));
    return true;
  }

  if (rest === "/workspace.js") {
    send(input.res, 200, "text/javascript; charset=utf-8", workspaceClientSource());
    return true;
  }

  if (rest === "/events") {
    input.res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-store",
      connection: "keep-alive",
    });
    input.res.write("data: ready\n\n");
    const group = listeners.get(input.team) ?? new Set<ServerResponse>();
    group.add(input.res);
    listeners.set(input.team, group);
    input.req.on("close", () => {
      group.delete(input.res);
    });
    return true;
  }

  const ctx = contextFor(input.team, input.root, input.dataDir);
  try {
    if (rest === "/workspace" && (input.req.method === "GET" || input.req.method === "HEAD")) {
      const bot = new URL(input.req.url ?? "/", "http://127.0.0.1").searchParams.get("bot") ?? undefined;
      send(input.res, 200, "application/json; charset=utf-8", JSON.stringify(snapshot(ctx, bot ?? undefined)));
      return true;
    }
    if (rest === "/chat" && input.req.method === "POST") {
      const raw = await readBody(input.req);
      const contentType = input.req.headers["content-type"] ?? "";
      if (contentType.includes("application/json")) {
        const parsed = chatRequestSchema.parse(JSON.parse(raw) as unknown);
        const result = await handleChat(ctx, parsed.bot, parsed.message);
        notify(input.team);
        send(input.res, 200, "application/json; charset=utf-8", JSON.stringify(result.snapshot));
        return true;
      }
      return false;
    }
    if (rest === "/select" && input.req.method === "POST") {
      const parsed = selectRequestSchema.parse(JSON.parse(await readBody(input.req)) as unknown);
      const result = await handleSelect(ctx, parsed.bot, {
        cardId: parsed.cardId,
        optionIds: parsed.optionIds,
        ...(parsed.customText === undefined ? {} : { customText: parsed.customText }),
        ...(parsed.skip === undefined ? {} : { skip: parsed.skip }),
      });
      notify(input.team);
      send(input.res, 200, "application/json; charset=utf-8", JSON.stringify(result.snapshot));
      return true;
    }
    if (rest === "/graph-state" && (input.req.method === "GET" || input.req.method === "HEAD")) {
      send(input.res, 200, "application/json; charset=utf-8", JSON.stringify(snapshot(ctx)));
      return true;
    }
    if (rest === "/graph-state" && input.req.method === "POST") {
      const body = JSON.parse(await readBody(input.req)) as { collapsed?: string[]; hiddenConnections?: string[] };
      const snap = saveGraphUi(ctx, body);
      send(input.res, 200, "application/json; charset=utf-8", JSON.stringify(snap));
      return true;
    }
    send(input.res, 404, "application/json; charset=utf-8", JSON.stringify({ error: "Not found" }));
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : "Fix: the workspace request failed.";
    send(input.res, 400, "application/json; charset=utf-8", JSON.stringify({ error: message }));
    return true;
  } finally {
    ctx.store.close();
  }
}
