import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const DEFAULT_DATA_DIR = "/var/lib/trio";

const TEAM_NAME = /^[a-z][a-z0-9-]{0,31}$/;
const RECORD_ID = /^[A-Za-z0-9._:-]{1,128}$/;

export type VisualBlock = {
  readonly kind: string;
  readonly payload: unknown;
};

export type OptionSelection = {
  readonly cardId: string;
  readonly optionIds: readonly string[];
  readonly customText?: string;
};

export type ConversationMessage = {
  readonly id: string;
  readonly bot: string;
  readonly role: "user" | "assistant" | "system";
  readonly text: string;
  readonly blocks: readonly VisualBlock[];
  readonly selection?: OptionSelection;
  readonly createdAt: string;
  readonly archived: boolean;
};

export type MemoryEntry = {
  readonly id: string;
  readonly bot: string;
  readonly text: string;
  readonly createdAt: string;
};

export type TrackedTask = {
  readonly id: string;
  readonly title: string;
  readonly status: string;
  readonly issueUrl?: string;
  readonly pullUrl?: string;
  readonly qaVerdict?: string;
  readonly qaEvidence?: string;
  readonly updatedAt: string;
  readonly archived: boolean;
};

export type CollectionQuery = {
  readonly bot?: string;
  readonly query?: string;
  readonly status?: string;
  readonly archived?: boolean;
  readonly page?: number;
  readonly pageSize?: number;
  readonly sort?: string;
};

export type CollectionPage<T> = {
  readonly items: readonly T[];
  readonly total: number;
  readonly page: number;
  readonly pageSize: number;
};

export type CustomBot = {
  readonly id: string;
  readonly role: string;
  readonly skills: string;
  readonly tools: readonly string[];
  readonly triggers: readonly string[];
  readonly limits: string;
};

export type HandoffRecord = {
  readonly id: string;
  readonly issueUrl: string;
  readonly sourceTeam: string;
  readonly targetTeam: string;
  readonly status: string;
  readonly summary?: string;
  readonly createdAt: string;
};

export type UsageEntry = {
  readonly id: string;
  readonly bot: string;
  readonly units: number;
  readonly createdAt: string;
};

export type GraphState = {
  readonly collapsed: readonly string[];
  readonly hiddenConnections: readonly string[];
  readonly graph: unknown;
};

export type ApprovalRecord = {
  readonly id: string;
  readonly cardId: string;
  readonly optionIds: readonly string[];
  readonly actor: string;
  readonly createdAt: string;
};

export type TeamStore = {
  readonly team: string;
  readonly file: string;
  appendMessage(
    input: Omit<ConversationMessage, "id" | "createdAt" | "archived"> & {
      id?: string;
      createdAt?: string;
      archived?: boolean;
    },
  ): ConversationMessage;
  listMessages(bot?: string): ConversationMessage[];
  pageMessages(query?: CollectionQuery): CollectionPage<ConversationMessage>;
  archiveMessages(ids: readonly string[]): { readonly archived: number };
  purgeMessages(input: { readonly ids: readonly string[]; readonly confirmCount: number }): { readonly deleted: number };
  remember(text: string, bot?: string): MemoryEntry;
  recall(query: string, bot?: string): MemoryEntry[];
  listMemory(bot?: string): MemoryEntry[];
  upsertTask(task: Omit<TrackedTask, "updatedAt" | "archived"> & { updatedAt?: string; archived?: boolean }): TrackedTask;
  listTasks(): TrackedTask[];
  pageTasks(query?: CollectionQuery): CollectionPage<TrackedTask>;
  pageChanges(query?: CollectionQuery): CollectionPage<TrackedTask>;
  archiveTasks(ids: readonly string[]): { readonly archived: number };
  purgeTasks(input: { readonly ids: readonly string[]; readonly confirmCount: number }): { readonly deleted: number };
  archiveChanges(ids: readonly string[]): { readonly archived: number };
  purgeChanges(input: { readonly ids: readonly string[]; readonly confirmCount: number }): { readonly deleted: number };
  upsertBot(bot: CustomBot): CustomBot;
  listBots(): CustomBot[];
  recordHandoff(input: Omit<HandoffRecord, "id" | "createdAt"> & { id?: string; createdAt?: string }): HandoffRecord;
  listHandoffs(): HandoffRecord[];
  recordApproval(input: Omit<ApprovalRecord, "id" | "createdAt"> & { id?: string; createdAt?: string }): ApprovalRecord;
  listApprovals(): ApprovalRecord[];
  recordUsage(bot: string, units: number): UsageEntry;
  listUsage(): UsageEntry[];
  saveGraphState(state: GraphState): GraphState;
  loadGraphState(): GraphState | undefined;
  close(): void;
};

export function assertTeamName(team: string): void {
  if (!TEAM_NAME.test(team)) {
    throw new Error("Fix: the team name is not allowed.");
  }
}

export function teamStorePath(dataDir: string, team: string): string {
  assertTeamName(team);
  if (team.includes("..") || team.includes("/") || team.includes("\\")) {
    throw new Error("Fix: the team store path is not allowed.");
  }
  const root = resolve(dataDir);
  const file = resolve(join(root, "teams", team, "state.db"));
  const rel = relative(root, file);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error("Fix: the team store path is not allowed.");
  }
  const expected = join("teams", team, "state.db");
  if (rel !== expected) {
    throw new Error("Fix: the team store path is not allowed.");
  }
  return file;
}

function asRow(row: unknown): Record<string, unknown> {
  if (typeof row !== "object" || row === null) return {};
  return row as Record<string, unknown>;
}

function parseJson<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function nowIso(value: string | undefined): string {
  return value !== undefined && value !== "" ? value : new Date().toISOString();
}

function pageOf(query: CollectionQuery | undefined): { page: number; pageSize: number; offset: number } {
  const page = query?.page !== undefined && Number.isInteger(query.page) && query.page > 0 ? query.page : 1;
  const rawSize = query?.pageSize !== undefined && Number.isInteger(query.pageSize) && query.pageSize > 0 ? query.pageSize : 20;
  const pageSize = Math.min(rawSize, 100);
  return { page, pageSize, offset: (page - 1) * pageSize };
}

function requireConfirm(ids: readonly string[], confirmCount: number): void {
  if (!Number.isInteger(confirmCount) || confirmCount !== ids.length) {
    throw new Error("Fix: purge confirmCount must match the selected count.");
  }
}

function requireId(value: string | undefined): string {
  const id = value !== undefined && value !== "" ? value : randomUUID();
  if (!RECORD_ID.test(id)) throw new Error("Fix: the record id is not allowed.");
  return id;
}

export {
  DEFAULT_DATA_DIR as WORKSPACE_MEMORY_DEFAULT_DATA_DIR,
  memoryNodeKeyFromText,
  openWorkspaceMemory,
  workspaceMemoryPath,
} from "./workspace-memory.ts";
export type {
  MemoryEdge,
  MemoryGraph,
  MemoryListQuery,
  MemoryNode,
  MemoryNodeType,
  MemoryPage,
  MemoryRelation,
  MemoryStatus,
  MemoryTimeline,
  MemoryTree,
  WorkspaceMemory,
  WriteFactInput,
  WriteFactResult,
} from "./workspace-memory.ts";

export function openTeamStore(options: { readonly team: string; readonly dataDir?: string }): TeamStore {
  const team = options.team;
  assertTeamName(team);
  const dataDir = options.dataDir !== undefined && options.dataDir !== "" ? options.dataDir : process.env.TRIO_DATA_DIR || DEFAULT_DATA_DIR;
  const file = teamStorePath(dataDir, team);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      bot TEXT NOT NULL,
      role TEXT NOT NULL,
      text TEXT NOT NULL,
      blocks TEXT NOT NULL,
      selection TEXT,
      created_at TEXT NOT NULL,
      archived INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS memory (
      id TEXT PRIMARY KEY,
      bot TEXT NOT NULL DEFAULT 'team',
      text TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      status TEXT NOT NULL,
      issue_url TEXT,
      pull_url TEXT,
      qa_verdict TEXT,
      qa_evidence TEXT,
      updated_at TEXT NOT NULL,
      archived INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS bots (
      id TEXT PRIMARY KEY,
      role TEXT NOT NULL,
      skills TEXT NOT NULL,
      tools TEXT NOT NULL,
      triggers TEXT NOT NULL,
      limits TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS handoffs (
      id TEXT PRIMARY KEY,
      issue_url TEXT NOT NULL,
      source_team TEXT NOT NULL,
      target_team TEXT NOT NULL,
      status TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS approvals (
      id TEXT PRIMARY KEY,
      card_id TEXT NOT NULL,
      option_ids TEXT NOT NULL,
      actor TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS usage (
      id TEXT PRIMARY KEY,
      bot TEXT NOT NULL,
      units INTEGER NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS kv (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);
  try {
    db.exec("ALTER TABLE memory ADD COLUMN bot TEXT NOT NULL DEFAULT 'team'");
  } catch {
    /* column already exists */
  }
  try {
    db.exec("ALTER TABLE handoffs ADD COLUMN summary TEXT NOT NULL DEFAULT ''");
  } catch {
    /* column already exists */
  }
  try {
    db.exec("ALTER TABLE messages ADD COLUMN archived INTEGER NOT NULL DEFAULT 0");
  } catch {
  }
  try {
    db.exec("ALTER TABLE tasks ADD COLUMN archived INTEGER NOT NULL DEFAULT 0");
  } catch {
  }

  function messageFromRow(raw: unknown): ConversationMessage {
    const row = asRow(raw);
    const selection = row.selection === null || row.selection === undefined ? undefined : parseJson<OptionSelection>(String(row.selection), { cardId: "", optionIds: [] });
    return {
      id: String(row.id),
      bot: String(row.bot),
      role: String(row.role) as ConversationMessage["role"],
      text: String(row.text),
      blocks: parseJson<VisualBlock[]>(String(row.blocks), []),
      createdAt: String(row.created_at),
      archived: Number(row.archived ?? 0) === 1,
      ...(selection === undefined ? {} : { selection }),
    };
  }

  function taskFromRow(raw: unknown): TrackedTask {
    const row = asRow(raw);
    return {
      id: String(row.id),
      title: String(row.title),
      status: String(row.status),
      updatedAt: String(row.updated_at),
      archived: Number(row.archived ?? 0) === 1,
      ...(row.issue_url === null || row.issue_url === undefined ? {} : { issueUrl: String(row.issue_url) }),
      ...(row.pull_url === null || row.pull_url === undefined ? {} : { pullUrl: String(row.pull_url) }),
      ...(row.qa_verdict === null || row.qa_verdict === undefined ? {} : { qaVerdict: String(row.qa_verdict) }),
      ...(row.qa_evidence === null || row.qa_evidence === undefined ? {} : { qaEvidence: String(row.qa_evidence) }),
    };
  }

  function taskStatusMatch(task: TrackedTask, status: string | undefined): boolean {
    if (status === undefined || status === "" || status === "all") return true;
    const value = `${task.status} ${task.qaVerdict ?? ""}`.toLowerCase();
    if (status === "failed") return value.includes("fail");
    if (status === "passed") return value.includes("pass") || task.status === "deployed";
    if (status === "progress") return !value.includes("fail") && !value.includes("pass") && task.status !== "deployed";
    return task.status === status;
  }

  function isChange(task: TrackedTask): boolean {
    return (task.issueUrl !== undefined && task.issueUrl !== "") || (task.pullUrl !== undefined && task.pullUrl !== "");
  }

  function pageTaskRows(query: CollectionQuery | undefined, changesOnly: boolean): CollectionPage<TrackedTask> {
    const paging = pageOf(query);
    const archived = query?.archived === true;
    const needle = query?.query?.trim().toLowerCase() ?? "";
    const rows = db
      .prepare("SELECT * FROM tasks WHERE archived = ? ORDER BY updated_at DESC, id DESC")
      .all(archived ? 1 : 0)
      .map((raw) => taskFromRow(raw))
      .filter((task) => (changesOnly ? isChange(task) : true))
      .filter((task) => taskStatusMatch(task, query?.status))
      .filter((task) => {
        if (needle === "") return true;
        const hay = `${task.title} ${task.status} ${task.issueUrl ?? ""} ${task.pullUrl ?? ""} ${task.qaVerdict ?? ""}`.toLowerCase();
        return hay.includes(needle);
      });
    const sort = query?.sort ?? "newest";
    rows.sort((left, right) => {
      if (sort === "oldest") return left.updatedAt.localeCompare(right.updatedAt) || left.id.localeCompare(right.id);
      if (sort === "failed") {
        const leftFail = `${left.status} ${left.qaVerdict ?? ""}`.toLowerCase().includes("fail") ? 0 : 1;
        const rightFail = `${right.status} ${right.qaVerdict ?? ""}`.toLowerCase().includes("fail") ? 0 : 1;
        if (leftFail !== rightFail) return leftFail - rightFail;
      }
      return right.updatedAt.localeCompare(left.updatedAt) || right.id.localeCompare(left.id);
    });
    return {
      items: rows.slice(paging.offset, paging.offset + paging.pageSize),
      total: rows.length,
      page: paging.page,
      pageSize: paging.pageSize,
    };
  }

  function archiveTaskIds(ids: readonly string[], changesOnly: boolean): { archived: number } {
    let archived = 0;
    for (const id of ids) {
      const row = db.prepare("SELECT * FROM tasks WHERE id = ?").get(id);
      if (row === undefined) continue;
      const task = taskFromRow(row);
      if (changesOnly && !isChange(task)) continue;
      const result = db.prepare("UPDATE tasks SET archived = 1 WHERE id = ? AND archived = 0").run(id);
      archived += Number(result.changes ?? 0);
    }
    return { archived };
  }

  function purgeTaskIds(
    input: { readonly ids: readonly string[]; readonly confirmCount: number },
    changesOnly: boolean,
  ): { deleted: number } {
    requireConfirm(input.ids, input.confirmCount);
    let deleted = 0;
    for (const id of input.ids) {
      const row = db.prepare("SELECT * FROM tasks WHERE id = ?").get(id);
      if (row === undefined) continue;
      const task = taskFromRow(row);
      if (!task.archived) throw new Error("Fix: purge only archived tasks.");
      if (changesOnly && !isChange(task)) continue;
      const result = db.prepare("DELETE FROM tasks WHERE id = ? AND archived = 1").run(id);
      deleted += Number(result.changes ?? 0);
    }
    return { deleted };
  }

  return {
    team,
    file,
    appendMessage(input) {
      const record: ConversationMessage = {
        id: requireId(input.id),
        bot: input.bot,
        role: input.role,
        text: input.text,
        blocks: input.blocks,
        createdAt: nowIso(input.createdAt),
        archived: input.archived === true,
        ...(input.selection === undefined ? {} : { selection: input.selection }),
      };
      db.prepare(
        "INSERT INTO messages (id, bot, role, text, blocks, selection, created_at, archived) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(
        record.id,
        record.bot,
        record.role,
        record.text,
        JSON.stringify(record.blocks),
        record.selection === undefined ? null : JSON.stringify(record.selection),
        record.createdAt,
        record.archived ? 1 : 0,
      );
      return record;
    },
    listMessages(bot) {
      const rows =
        bot === undefined
          ? db.prepare("SELECT * FROM messages WHERE archived = 0 ORDER BY created_at, rowid").all()
          : db.prepare("SELECT * FROM messages WHERE bot = ? AND archived = 0 ORDER BY created_at, rowid").all(bot);
      return rows.map((raw) => messageFromRow(raw));
    },
    pageMessages(query) {
      const paging = pageOf(query);
      const archived = query?.archived === true ? 1 : 0;
      const clauses = ["archived = ?"];
      const params: Array<string | number> = [archived];
      if (query?.bot !== undefined && query.bot !== "") {
        clauses.push("bot = ?");
        params.push(query.bot);
      }
      if (query?.query !== undefined && query.query.trim() !== "") {
        clauses.push("instr(lower(text), ?) > 0");
        params.push(query.query.trim().toLowerCase());
      }
      const where = `WHERE ${clauses.join(" AND ")}`;
      const total = Number(asRow(db.prepare(`SELECT COUNT(*) AS n FROM messages ${where}`).get(...params)).n ?? 0);
      const rows = db
        .prepare(`SELECT * FROM messages ${where} ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?`)
        .all(...params, paging.pageSize, paging.offset)
        .map((raw) => messageFromRow(raw))
        .reverse();
      return { items: rows, total, page: paging.page, pageSize: paging.pageSize };
    },
    archiveMessages(ids) {
      let archived = 0;
      for (const id of ids) {
        const result = db.prepare("UPDATE messages SET archived = 1 WHERE id = ? AND archived = 0").run(id);
        archived += Number(result.changes ?? 0);
      }
      return { archived };
    },
    purgeMessages(input) {
      requireConfirm(input.ids, input.confirmCount);
      let deleted = 0;
      for (const id of input.ids) {
        const row = db.prepare("SELECT archived FROM messages WHERE id = ?").get(id);
        if (row === undefined) continue;
        if (Number(asRow(row).archived ?? 0) !== 1) throw new Error("Fix: purge only archived chat messages.");
        const result = db.prepare("DELETE FROM messages WHERE id = ? AND archived = 1").run(id);
        deleted += Number(result.changes ?? 0);
      }
      return { deleted };
    },
    remember(text, bot = "team") {
      const trimmed = text.trim();
      if (trimmed === "") throw new Error("Fix: memory text is empty.");
      const owner = bot.trim() === "" ? "team" : bot.trim();
      const entry = { id: randomUUID(), bot: owner, text: trimmed, createdAt: new Date().toISOString() };
      db.prepare("INSERT INTO memory (id, bot, text, created_at) VALUES (?, ?, ?, ?)").run(
        entry.id,
        entry.bot,
        entry.text,
        entry.createdAt,
      );
      return entry;
    },
    recall(query, bot) {
      const needle = query.trim().toLowerCase();
      if (needle === "") return [];
      const rows =
        bot === undefined
          ? db
              .prepare("SELECT id, bot, text, created_at FROM memory WHERE instr(lower(text), ?) > 0 ORDER BY created_at, id")
              .all(needle)
          : db
              .prepare(
                "SELECT id, bot, text, created_at FROM memory WHERE bot = ? AND instr(lower(text), ?) > 0 ORDER BY created_at, id",
              )
              .all(bot, needle);
      return rows.map((raw) => {
        const row = asRow(raw);
        return {
          id: String(row.id),
          bot: String(row.bot ?? "team"),
          text: String(row.text),
          createdAt: String(row.created_at),
        };
      });
    },
    listMemory(bot) {
      const rows =
        bot === undefined
          ? db.prepare("SELECT id, bot, text, created_at FROM memory ORDER BY created_at, id").all()
          : db.prepare("SELECT id, bot, text, created_at FROM memory WHERE bot = ? ORDER BY created_at, id").all(bot);
      return rows.map((raw) => {
        const row = asRow(raw);
        return {
          id: String(row.id),
          bot: String(row.bot ?? "team"),
          text: String(row.text),
          createdAt: String(row.created_at),
        };
      });
    },
    upsertTask(task) {
      const record: TrackedTask = {
        id: requireId(task.id),
        title: task.title,
        status: task.status,
        updatedAt: nowIso(task.updatedAt),
        archived: task.archived === true,
        ...(task.issueUrl === undefined ? {} : { issueUrl: task.issueUrl }),
        ...(task.pullUrl === undefined ? {} : { pullUrl: task.pullUrl }),
        ...(task.qaVerdict === undefined ? {} : { qaVerdict: task.qaVerdict }),
        ...(task.qaEvidence === undefined ? {} : { qaEvidence: task.qaEvidence }),
      };
      db.prepare(
        `INSERT INTO tasks (id, title, status, issue_url, pull_url, qa_verdict, qa_evidence, updated_at, archived)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           title = excluded.title,
           status = excluded.status,
           issue_url = excluded.issue_url,
           pull_url = excluded.pull_url,
           qa_verdict = excluded.qa_verdict,
           qa_evidence = excluded.qa_evidence,
           updated_at = excluded.updated_at`,
      ).run(
        record.id,
        record.title,
        record.status,
        record.issueUrl ?? null,
        record.pullUrl ?? null,
        record.qaVerdict ?? null,
        record.qaEvidence ?? null,
        record.updatedAt,
        record.archived ? 1 : 0,
      );
      return record;
    },
    listTasks() {
      return db.prepare("SELECT * FROM tasks WHERE archived = 0 ORDER BY updated_at, id").all().map((raw) => taskFromRow(raw));
    },
    pageTasks(query) {
      return pageTaskRows(query, false);
    },
    pageChanges(query) {
      return pageTaskRows(query, true);
    },
    archiveTasks(ids) {
      return archiveTaskIds(ids, false);
    },
    archiveChanges(ids) {
      return archiveTaskIds(ids, true);
    },
    purgeTasks(input) {
      return purgeTaskIds(input, false);
    },
    purgeChanges(input) {
      return purgeTaskIds(input, true);
    },
    upsertBot(bot) {
      if (!RECORD_ID.test(bot.id)) throw new Error("Fix: the bot id is not allowed.");
      db.prepare(
        `INSERT INTO bots (id, role, skills, tools, triggers, limits) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           role = excluded.role,
           skills = excluded.skills,
           tools = excluded.tools,
           triggers = excluded.triggers,
           limits = excluded.limits`,
      ).run(bot.id, bot.role, bot.skills, JSON.stringify(bot.tools), JSON.stringify(bot.triggers), bot.limits);
      return bot;
    },
    listBots() {
      return db.prepare("SELECT * FROM bots ORDER BY id").all().map((raw) => {
        const row = asRow(raw);
        return {
          id: String(row.id),
          role: String(row.role),
          skills: String(row.skills),
          tools: parseJson<string[]>(String(row.tools), []),
          triggers: parseJson<string[]>(String(row.triggers), []),
          limits: String(row.limits),
        };
      });
    },
    recordHandoff(input) {
      assertTeamName(input.sourceTeam);
      assertTeamName(input.targetTeam);
      if (input.sourceTeam !== team && input.targetTeam !== team) {
        throw new Error("Fix: a handoff record must name this team.");
      }
      const record: HandoffRecord = {
        id: requireId(input.id),
        issueUrl: input.issueUrl,
        sourceTeam: input.sourceTeam,
        targetTeam: input.targetTeam,
        status: input.status,
        summary: input.summary ?? "",
        createdAt: nowIso(input.createdAt),
      };
      db.prepare(
        "INSERT INTO handoffs (id, issue_url, source_team, target_team, status, summary, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ).run(
        record.id,
        record.issueUrl,
        record.sourceTeam,
        record.targetTeam,
        record.status,
        record.summary ?? "",
        record.createdAt,
      );
      return record;
    },
    listHandoffs() {
      return db.prepare("SELECT * FROM handoffs ORDER BY created_at, id").all().map((raw) => {
        const row = asRow(raw);
        return {
          id: String(row.id),
          issueUrl: String(row.issue_url),
          sourceTeam: String(row.source_team),
          targetTeam: String(row.target_team),
          status: String(row.status),
          summary: String(row.summary ?? ""),
          createdAt: String(row.created_at),
        };
      });
    },
    recordApproval(input) {
      const record: ApprovalRecord = {
        id: requireId(input.id),
        cardId: input.cardId,
        optionIds: input.optionIds,
        actor: input.actor,
        createdAt: nowIso(input.createdAt),
      };
      db.prepare("INSERT INTO approvals (id, card_id, option_ids, actor, created_at) VALUES (?, ?, ?, ?, ?)").run(
        record.id,
        record.cardId,
        JSON.stringify(record.optionIds),
        record.actor,
        record.createdAt,
      );
      return record;
    },
    listApprovals() {
      return db.prepare("SELECT * FROM approvals ORDER BY created_at, id").all().map((raw) => {
        const row = asRow(raw);
        return {
          id: String(row.id),
          cardId: String(row.card_id),
          optionIds: parseJson<string[]>(String(row.option_ids), []),
          actor: String(row.actor),
          createdAt: String(row.created_at),
        };
      });
    },
    recordUsage(bot, units) {
      const entry: UsageEntry = {
        id: randomUUID(),
        bot,
        units: Number.isFinite(units) && units > 0 ? Math.trunc(units) : 1,
        createdAt: new Date().toISOString(),
      };
      db.prepare("INSERT INTO usage (id, bot, units, created_at) VALUES (?, ?, ?, ?)").run(
        entry.id,
        entry.bot,
        entry.units,
        entry.createdAt,
      );
      return entry;
    },
    listUsage() {
      return db.prepare("SELECT * FROM usage ORDER BY created_at, id").all().map((raw) => {
        const row = asRow(raw);
        return {
          id: String(row.id),
          bot: String(row.bot),
          units: Number(row.units),
          createdAt: String(row.created_at),
        };
      });
    },
    saveGraphState(state) {
      db.prepare("INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(
        "graph-state",
        JSON.stringify(state),
      );
      return state;
    },
    loadGraphState() {
      const row = db.prepare("SELECT value FROM kv WHERE key = ?").get("graph-state");
      if (row === undefined) return undefined;
      return parseJson<GraphState | undefined>(String(asRow(row).value), undefined);
    },
    close() {
      db.close();
    },
  };
}
