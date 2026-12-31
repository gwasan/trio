import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { openTeamStore, teamStorePath } from "../../team-store/src/index.ts";
import { workspaceMemoryPath } from "../../team-store/src/workspace-memory.ts";
import {
  openWorkspaceMemory,
  type MemoryNodeType,
  type MemoryStatus,
} from "../../team-store/src/workspace-memory.ts";
import { workspaceClientSource } from "./client.ts";
import { mermaidClientSource } from "./mermaid-bundle.ts";
import { loadConfiguredTeams, loadTargetRepos, loadWorkspaceTargetRepos, resolveDataDir, resolveTargetRoot } from "./config.ts";
import { productCheckoutPath } from "./generate-products.ts";
import { loadProductWorkspace, productsForTeam, roleModel } from "./product-config.ts";
import { seedCharterPlaceholders } from "./charter.ts";
import { handleChat, handleSelect, saveGraphUi, SelectConflictError, snapshot, type EngineContext } from "./engine.ts";
import { refreshRepoMemory } from "./memory-refresh.ts";
import { createWorkspaceProvider } from "./provider.ts";
import {
  chatRequestSchema,
  collectionArchiveSchema,
  collectionPurgeSchema,
  memoryArchiveSchema,
  memoryPurgeSchema,
  memoryWriteSchema,
  selectRequestSchema,
} from "./schema.ts";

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
  const resolved = resolveDataDir(dataDir, root);
  seedCharterPlaceholders(resolved, team);
  const repos = loadTargetRepos(root, team);
  const store = openTeamStore({ team, dataDir: resolved });
  const targetRoot = resolveTargetRoot(team, repos, root, dirname(store.file));
  const workspace = loadProductWorkspace(root);
  const chatModel = roleModel(workspace, "chat") ?? roleModel(workspace, "chief_of_staff");
  const engineerModel = roleModel(workspace, "engineer");
  const provider = chatModel === undefined ? createWorkspaceProvider() : createWorkspaceProvider(chatModel);
  const engineerProvider = engineerModel === undefined ? provider : createWorkspaceProvider(engineerModel);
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
    dataDir: resolveDataDir(dataDir, root),
    ...(targetRoot === undefined ? {} : { targetRoot }),
    qaUrls,
    ...(provider === undefined ? {} : { provider }),
    ...(engineerProvider === undefined ? {} : { engineerProvider }),
    actor: team,
    onProgress: () => notify(team),
  };
}

function refreshConnectedMemory(memory: ReturnType<typeof openWorkspaceMemory>, root: string, dataDir: string | undefined): void {
  const resolved = resolveDataDir(dataDir, root);
  const workspace = loadProductWorkspace(root);
  const configuredRepos = loadWorkspaceTargetRepos(root);
  for (const team of loadConfiguredTeams(root)) {
    const repos = loadTargetRepos(root, team);
    const store = openTeamStore({ team, dataDir: resolved });
    try {
      const targetRoot = resolveTargetRoot(team, repos, root, dirname(store.file));
      refreshRepoMemory(memory, {
        team,
        targetRepos: repos,
        configuredRepos,
        targetRoots: [
          ...(targetRoot === undefined ? [] : [targetRoot]),
          ...productsForTeam(workspace, team).map((product) => productCheckoutPath(root, product)),
        ],
        ...(targetRoot === undefined ? {} : { targetRoot }),
      });
    } finally {
      store.close();
    }
  }
}

function notify(team: string): void {
  const group = listeners.get(team);
  if (group === undefined) return;
  for (const res of group) {
    res.write(`data: refresh\n\n`);
  }
}

function notifyAll(): void {
  for (const team of listeners.keys()) notify(team);
}

function collectionQuery(url: URL): {
  bot?: string;
  query?: string;
  status?: string;
  archived?: boolean;
  page?: number;
  pageSize?: number;
  sort?: string;
} {
  const bot = url.searchParams.get("bot") ?? "";
  const query = url.searchParams.get("q") ?? url.searchParams.get("query") ?? "";
  const status = url.searchParams.get("status") ?? "";
  const archived = url.searchParams.get("archived") ?? "";
  const page = Number(url.searchParams.get("page") ?? "");
  const pageSize = Number(url.searchParams.get("pageSize") ?? "");
  const sort = url.searchParams.get("sort") ?? "";
  return {
    ...(bot === "" ? {} : { bot }),
    ...(query === "" ? {} : { query }),
    ...(status === "" ? {} : { status }),
    ...(archived === "1" || archived === "true" ? { archived: true } : {}),
    ...(Number.isInteger(page) && page > 0 ? { page } : {}),
    ...(Number.isInteger(pageSize) && pageSize > 0 ? { pageSize } : {}),
    ...(sort === "newest" || sort === "oldest" || sort === "failed" ? { sort } : {}),
  };
}

function memoryQuery(url: URL): {
  view?: string;
  type?: MemoryNodeType;
  status?: MemoryStatus;
  team?: string;
  query?: string;
  page?: number;
  pageSize?: number;
  sort?: string;
} {
  const type = url.searchParams.get("type") ?? "";
  const status = url.searchParams.get("status") ?? "";
  const team = url.searchParams.get("team") ?? "";
  const query = url.searchParams.get("q") ?? url.searchParams.get("query") ?? "";
  const page = Number(url.searchParams.get("page") ?? "");
  const pageSize = Number(url.searchParams.get("pageSize") ?? "");
  const view = url.searchParams.get("view") ?? "";
  const sort = url.searchParams.get("sort") ?? "";
  return {
    ...(view === "" ? {} : { view }),
    ...(type === "" ? {} : { type: type as MemoryNodeType }),
    ...(status === "" ? {} : { status: status as MemoryStatus }),
    ...(team === "" ? {} : { team }),
    ...(query === "" ? {} : { query }),
    ...(Number.isInteger(page) && page > 0 ? { page } : {}),
    ...(Number.isInteger(pageSize) && pageSize > 0 ? { pageSize } : {}),
    ...(sort === "newest" || sort === "oldest" ? { sort } : {}),
  };
}

function copySqliteReadOnly(from: string, to: string): void {
  if (!existsSync(from)) return;
  mkdirSync(dirname(to), { recursive: true });
  for (const suffix of ["", "-wal", "-shm"]) {
    if (existsSync(from + suffix)) copyFileSync(from + suffix, to + suffix);
  }
}

function copyTeamStateReadOnly(source: string, scratch: string, team: string): void {
  copySqliteReadOnly(teamStorePath(source, team), teamStorePath(scratch, team));
  copySqliteReadOnly(workspaceMemoryPath(source), workspaceMemoryPath(scratch));
}

const smokeChatHits = new Map<string, number[]>();
const SMOKE_CHAT_LIMIT = 5;
const SMOKE_CHAT_WINDOW_MS = 60_000;

function smokeChatAllowed(team: string, now = Date.now()): boolean {
  const recent = (smokeChatHits.get(team) ?? []).filter((at) => now - at < SMOKE_CHAT_WINDOW_MS);
  if (recent.length >= SMOKE_CHAT_LIMIT) {
    smokeChatHits.set(team, recent);
    return false;
  }
  recent.push(now);
  smokeChatHits.set(team, recent);
  return true;
}

async function smokeChat(input: {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly team: string;
  readonly root: string;
  readonly dataDir: string | undefined;
}): Promise<void> {
  if (!smokeChatAllowed(input.team)) {
    send(input.res, 429, "application/json; charset=utf-8", JSON.stringify({ error: "Fix: too many dry-run chat checks for this team. Try again in a minute." }));
    return;
  }
  let body: { bot?: unknown; message?: unknown; team?: unknown; scope?: unknown };
  try {
    body = JSON.parse(await readBody(input.req)) as typeof body;
  } catch {
    send(input.res, 400, "application/json; charset=utf-8", JSON.stringify({ error: "Fix: send a JSON body with a message." }));
    return;
  }
  if ((body.team !== undefined && body.team !== input.team) || (body.scope !== undefined && body.scope !== input.team)) {
    send(input.res, 403, "application/json; charset=utf-8", JSON.stringify({ error: "Fix: the dry-run chat only accepts this team's own scope." }));
    return;
  }
  const message = typeof body.message === "string" ? body.message.trim() : "";
  const bot = typeof body.bot === "string" && body.bot !== "" ? body.bot : "chief-of-staff";
  if (message === "") {
    send(input.res, 400, "application/json; charset=utf-8", JSON.stringify({ error: "Fix: the message is empty." }));
    return;
  }
  const scratch = mkdtempSync(join(tmpdir(), "trio-smoke-chat-"));
  let store: ReturnType<typeof openTeamStore> | undefined;
  try {
    const source = resolveDataDir(input.dataDir, input.root);
    copyTeamStateReadOnly(source, scratch, input.team);
    seedCharterPlaceholders(scratch, input.team);
    const repos = loadTargetRepos(input.root, input.team);
    store = openTeamStore({ team: input.team, dataDir: scratch });
    const workspace = loadProductWorkspace(input.root);
    const chatModel = roleModel(workspace, "chat") ?? roleModel(workspace, "chief_of_staff");
    const provider = chatModel === undefined ? createWorkspaceProvider() : createWorkspaceProvider(chatModel);
    const targetRoot = resolveTargetRoot(input.team, repos, input.root, dirname(store.file));
    const ctx: EngineContext = {
      team: input.team,
      store,
      targetRepos: repos,
      teams: loadConfiguredTeams(input.root),
      configRoot: input.root,
      dataDir: scratch,
      ...(targetRoot === undefined ? {} : { targetRoot }),
      ...(provider === undefined ? {} : { provider }),
      actor: input.team,
    };
    const previous = new Set(store.listMessages().map((item) => item.id));
    const result = await handleChat(ctx, bot, message);
    const replies = result.messages.filter((item) => !previous.has(item.id) && item.role === "assistant" && item.bot === "chief-of-staff");
    const hasCard = (purpose: string): boolean => replies.some((item) => item.blocks.some((block) => block.kind === "option-card" && (block.payload as { purpose?: unknown }).purpose === purpose));
    const failed = replies.some((item) => item.text.startsWith("Fix: ") || item.blocks.some((block) => block.kind === "status" && (block.payload as { state?: unknown }).state === "planning-failed"));
    const plan = hasCard("plan") && !failed;
    const charter = hasCard("charter");
    send(input.res, 200, "application/json; charset=utf-8", JSON.stringify({
      team: input.team,
      dryRun: true,
      replied: replies.length > 0,
      plan,
      charter,
      failed,
      reply: replies.at(-1)?.text ?? "",
    }));
  } catch {
    send(input.res, 200, "application/json; charset=utf-8", JSON.stringify({
      team: input.team,
      dryRun: true,
      replied: true,
      plan: false,
      charter: false,
      failed: true,
      reply: "Fix: the dry-run chat could not finish. Check that the team's data folder and configuration can be read.",
    }));
  } finally {
    store?.close();
    rmSync(scratch, { recursive: true, force: true });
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

  if (rest === "/mermaid.js") {
    try {
      send(input.res, 200, "text/javascript; charset=utf-8", await mermaidClientSource());
    } catch {
      send(input.res, 500, "text/plain; charset=utf-8", "The diagram script could not be built.");
    }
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

  if (rest === "/smoke-chat" && input.req.method === "POST") {
    await smokeChat({ req: input.req, res: input.res, team: input.team, root: input.root, dataDir: input.dataDir });
    return true;
  }

  if (rest.startsWith("/proof/") && (input.req.method === "GET" || input.req.method === "HEAD")) {
    const parts = rest.slice("/proof/".length).split("/");
    const commit = parts[0] ?? "";
    const name = parts[1] ?? "";
    if (!/^[0-9a-f]{7,64}$/.test(commit) || !/^[a-z0-9.-]+$/.test(name) || name.includes("..")) {
      send(input.res, 404, "text/plain; charset=utf-8", "Not found");
      return true;
    }
    const proofCtx = contextFor(input.team, input.root, input.dataDir);
    const file = join(dirname(proofCtx.store.file), "proof", commit, name);
    proofCtx.store.close();
    if (!existsSync(file)) {
      send(input.res, 404, "text/plain; charset=utf-8", "Not found");
      return true;
    }
    const type = name.endsWith(".webm") ? "video/webm" : name.endsWith(".png") ? "image/png" : "application/json; charset=utf-8";
    input.res.writeHead(200, { "content-type": type, "cache-control": "no-store" });
    input.res.end(readFileSync(file));
    return true;
  }

  const ctx = contextFor(input.team, input.root, input.dataDir);
  try {
    if (rest === "/workspace" && (input.req.method === "GET" || input.req.method === "HEAD")) {
      const bot = new URL(input.req.url ?? "/", "http://127.0.0.1").searchParams.get("bot") ?? undefined;
      let lastError: unknown;
      for (let attempt = 0; attempt < 8; attempt += 1) {
        try {
          send(input.res, 200, "application/json; charset=utf-8", JSON.stringify(snapshot(ctx, bot ?? undefined)));
          return true;
        } catch (error) {
          lastError = error;
          const message = error instanceof Error ? error.message : String(error);
          if (!message.includes("locked") && !message.includes("busy")) throw error;
          await new Promise((resolveWait) => setTimeout(resolveWait, 40 * (attempt + 1)));
        }
      }
      throw lastError instanceof Error ? lastError : new Error("Fix: workspace stayed locked.");
    }
    if (rest === "/messages" && (input.req.method === "GET" || input.req.method === "HEAD")) {
      const query = collectionQuery(new URL(input.req.url ?? "/", "http://127.0.0.1"));
      send(input.res, 200, "application/json; charset=utf-8", JSON.stringify(ctx.store.pageMessages(query)));
      return true;
    }
    if (rest === "/messages/archive" && input.req.method === "POST") {
      const parsed = collectionArchiveSchema.parse(JSON.parse(await readBody(input.req)) as unknown);
      const result = ctx.store.archiveMessages(parsed.ids);
      notify(input.team);
      send(input.res, 200, "application/json; charset=utf-8", JSON.stringify(result));
      return true;
    }
    if (rest === "/messages/purge" && input.req.method === "POST") {
      const parsed = collectionPurgeSchema.parse(JSON.parse(await readBody(input.req)) as unknown);
      const result = ctx.store.purgeMessages(parsed);
      notify(input.team);
      send(input.res, 200, "application/json; charset=utf-8", JSON.stringify(result));
      return true;
    }
    if (rest === "/tasks" && (input.req.method === "GET" || input.req.method === "HEAD")) {
      const query = collectionQuery(new URL(input.req.url ?? "/", "http://127.0.0.1"));
      send(input.res, 200, "application/json; charset=utf-8", JSON.stringify(ctx.store.pageTasks(query)));
      return true;
    }
    if (rest === "/tasks/archive" && input.req.method === "POST") {
      const parsed = collectionArchiveSchema.parse(JSON.parse(await readBody(input.req)) as unknown);
      const result = ctx.store.archiveTasks(parsed.ids);
      notify(input.team);
      send(input.res, 200, "application/json; charset=utf-8", JSON.stringify(result));
      return true;
    }
    if (rest === "/tasks/purge" && input.req.method === "POST") {
      const parsed = collectionPurgeSchema.parse(JSON.parse(await readBody(input.req)) as unknown);
      const result = ctx.store.purgeTasks(parsed);
      notify(input.team);
      send(input.res, 200, "application/json; charset=utf-8", JSON.stringify(result));
      return true;
    }
    if (rest === "/changes" && (input.req.method === "GET" || input.req.method === "HEAD")) {
      const query = collectionQuery(new URL(input.req.url ?? "/", "http://127.0.0.1"));
      send(input.res, 200, "application/json; charset=utf-8", JSON.stringify(ctx.store.pageChanges(query)));
      return true;
    }
    if (rest === "/changes/archive" && input.req.method === "POST") {
      const parsed = collectionArchiveSchema.parse(JSON.parse(await readBody(input.req)) as unknown);
      const result = ctx.store.archiveChanges(parsed.ids);
      notify(input.team);
      send(input.res, 200, "application/json; charset=utf-8", JSON.stringify(result));
      return true;
    }
    if (rest === "/changes/purge" && input.req.method === "POST") {
      const parsed = collectionPurgeSchema.parse(JSON.parse(await readBody(input.req)) as unknown);
      const result = ctx.store.purgeChanges(parsed);
      notify(input.team);
      send(input.res, 200, "application/json; charset=utf-8", JSON.stringify(result));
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
      let result: Awaited<ReturnType<typeof handleSelect>>;
      try {
        result = await handleSelect(ctx, parsed.bot, {
          cardId: parsed.cardId,
          optionIds: parsed.optionIds,
          ...(parsed.customText === undefined ? {} : { customText: parsed.customText }),
          ...(parsed.skip === undefined ? {} : { skip: parsed.skip }),
        });
      } catch (error) {
        if (!(error instanceof SelectConflictError)) throw error;
        send(input.res, 409, "application/json; charset=utf-8", JSON.stringify({ error: error.message }));
        return true;
      }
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
    if (rest === "/memory" && (input.req.method === "GET" || input.req.method === "HEAD")) {
      const url = new URL(input.req.url ?? "/", "http://127.0.0.1");
      const query = memoryQuery(url);
      const listQuery = {
        ...(query.type === undefined ? {} : { type: query.type }),
        ...(query.status === undefined ? {} : { status: query.status }),
        ...(query.team === undefined ? {} : { team: query.team }),
        ...(query.query === undefined ? {} : { query: query.query }),
        ...(query.page === undefined ? {} : { page: query.page }),
        ...(query.pageSize === undefined ? {} : { pageSize: query.pageSize }),
        ...(query.sort === undefined ? {} : { sort: query.sort }),
      };
      let lastError: unknown;
      for (let attempt = 0; attempt < 8; attempt += 1) {
        const memory = openWorkspaceMemory({ dataDir: resolveDataDir(input.dataDir, input.root) });
        try {
          refreshConnectedMemory(memory, input.root, input.dataDir);
          if (query.view === "tree") {
            send(input.res, 200, "application/json; charset=utf-8", JSON.stringify(memory.tree(listQuery)));
            return true;
          }
          if (query.view === "timeline") {
            send(input.res, 200, "application/json; charset=utf-8", JSON.stringify(memory.timeline(listQuery)));
            return true;
          }
          if (query.view === "graph") {
            send(input.res, 200, "application/json; charset=utf-8", JSON.stringify(memory.graph(listQuery)));
            return true;
          }
          send(input.res, 200, "application/json; charset=utf-8", JSON.stringify(memory.listNodes(listQuery)));
          return true;
        } catch (error) {
          lastError = error;
          const message = error instanceof Error ? error.message : String(error);
          if (!message.includes("locked") && !message.includes("busy")) throw error;
          await new Promise((resolveWait) => setTimeout(resolveWait, 40 * (attempt + 1)));
        } finally {
          memory.close();
        }
      }
      throw lastError instanceof Error ? lastError : new Error("Fix: workspace memory stayed locked.");
    }
    if (rest === "/memory" && input.req.method === "POST") {
      const parsed = memoryWriteSchema.parse(JSON.parse(await readBody(input.req)) as unknown);
      const memory = openWorkspaceMemory({ dataDir: resolveDataDir(input.dataDir, input.root) });
      try {
        const existing = parsed.id === undefined ? undefined : memory.getNode(parsed.id);
        if (parsed.id !== undefined && existing === undefined) throw new Error("Fix: the memory node is missing.");
        const nodeKey = parsed.nodeKey ?? existing?.nodeKey;
        const type = parsed.type ?? existing?.type;
        const title = parsed.title ?? existing?.title;
        const sourceRef = parsed.sourceRef ?? existing?.sourceRef ?? `edit:${input.team}`;
        if (nodeKey === undefined || type === undefined || title === undefined) {
          throw new Error("Fix: memory node key, type, and title are required.");
        }
        const result = memory.writeFact({
          nodeKey,
          type,
          title,
          content: parsed.content,
          team: input.team,
          sourceRef,
          ...(parsed.supersedesId === undefined ? (existing === undefined ? {} : { supersedesId: existing.id }) : { supersedesId: parsed.supersedesId }),
        });
        notifyAll();
        send(input.res, 200, "application/json; charset=utf-8", JSON.stringify(result));
        return true;
      } finally {
        memory.close();
      }
    }
    if (rest === "/memory/archive" && input.req.method === "POST") {
      const parsed = memoryArchiveSchema.parse(JSON.parse(await readBody(input.req)) as unknown);
      const memory = openWorkspaceMemory({ dataDir: resolveDataDir(input.dataDir, input.root) });
      try {
        const node = memory.archive(parsed.id);
        notifyAll();
        send(input.res, 200, "application/json; charset=utf-8", JSON.stringify({ node }));
        return true;
      } finally {
        memory.close();
      }
    }
    if (rest === "/memory/purge" && input.req.method === "POST") {
      const parsed = memoryPurgeSchema.parse(JSON.parse(await readBody(input.req)) as unknown);
      const memory = openWorkspaceMemory({ dataDir: resolveDataDir(input.dataDir, input.root) });
      try {
        const result = memory.purge({
          ...(parsed.ids === undefined ? {} : { ids: parsed.ids }),
          ...(parsed.olderThan === undefined ? {} : { olderThan: parsed.olderThan }),
        });
        notifyAll();
        send(input.res, 200, "application/json; charset=utf-8", JSON.stringify(result));
        return true;
      } finally {
        memory.close();
      }
    }
    if (rest === "/memory/refresh" && input.req.method === "POST") {
      const memory = openWorkspaceMemory({ dataDir: resolveDataDir(input.dataDir, input.root) });
      try {
        const result = refreshRepoMemory(memory, {
          team: input.team,
          targetRepos: ctx.targetRepos,
          configuredRepos: loadWorkspaceTargetRepos(input.root),
          targetRoots: [
            ...(ctx.targetRoot === undefined ? [] : [ctx.targetRoot]),
            ...productsForTeam(loadProductWorkspace(input.root), input.team).map((product) => productCheckoutPath(input.root, product)),
          ],
          ...(ctx.targetRoot === undefined ? {} : { targetRoot: ctx.targetRoot }),
        });
        notifyAll();
        send(input.res, 200, "application/json; charset=utf-8", JSON.stringify(result));
        return true;
      } finally {
        memory.close();
      }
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
