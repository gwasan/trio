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
  appendMessage(input: Omit<ConversationMessage, "id" | "createdAt"> & { id?: string; createdAt?: string }): ConversationMessage;
  listMessages(bot?: string): ConversationMessage[];
  remember(text: string, bot?: string): MemoryEntry;
  recall(query: string, bot?: string): MemoryEntry[];
  listMemory(bot?: string): MemoryEntry[];
  upsertTask(task: Omit<TrackedTask, "updatedAt"> & { updatedAt?: string }): TrackedTask;
  listTasks(): TrackedTask[];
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
  db.exec(`
    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      bot TEXT NOT NULL,
      role TEXT NOT NULL,
      text TEXT NOT NULL,
      blocks TEXT NOT NULL,
      selection TEXT,
      created_at TEXT NOT NULL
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
      updated_at TEXT NOT NULL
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
        ...(input.selection === undefined ? {} : { selection: input.selection }),
      };
      db.prepare(
        "INSERT INTO messages (id, bot, role, text, blocks, selection, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ).run(
        record.id,
        record.bot,
        record.role,
        record.text,
        JSON.stringify(record.blocks),
        record.selection === undefined ? null : JSON.stringify(record.selection),
        record.createdAt,
      );
      return record;
    },
    listMessages(bot) {
      const rows =
        bot === undefined
          ? db.prepare("SELECT * FROM messages ORDER BY created_at, id").all()
          : db.prepare("SELECT * FROM messages WHERE bot = ? ORDER BY created_at, id").all(bot);
      return rows.map((raw) => {
        const row = asRow(raw);
        const selection = row.selection === null || row.selection === undefined ? undefined : parseJson<OptionSelection>(String(row.selection), { cardId: "", optionIds: [] });
        return {
          id: String(row.id),
          bot: String(row.bot),
          role: String(row.role) as ConversationMessage["role"],
          text: String(row.text),
          blocks: parseJson<VisualBlock[]>(String(row.blocks), []),
          createdAt: String(row.created_at),
          ...(selection === undefined ? {} : { selection }),
        };
      });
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
        ...(task.issueUrl === undefined ? {} : { issueUrl: task.issueUrl }),
        ...(task.pullUrl === undefined ? {} : { pullUrl: task.pullUrl }),
        ...(task.qaVerdict === undefined ? {} : { qaVerdict: task.qaVerdict }),
        ...(task.qaEvidence === undefined ? {} : { qaEvidence: task.qaEvidence }),
      };
      db.prepare(
        `INSERT INTO tasks (id, title, status, issue_url, pull_url, qa_verdict, qa_evidence, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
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
      );
      return record;
    },
    listTasks() {
      return db.prepare("SELECT * FROM tasks ORDER BY updated_at, id").all().map((raw) => {
        const row = asRow(raw);
        return {
          id: String(row.id),
          title: String(row.title),
          status: String(row.status),
          updatedAt: String(row.updated_at),
          ...(row.issue_url === null || row.issue_url === undefined ? {} : { issueUrl: String(row.issue_url) }),
          ...(row.pull_url === null || row.pull_url === undefined ? {} : { pullUrl: String(row.pull_url) }),
          ...(row.qa_verdict === null || row.qa_verdict === undefined ? {} : { qaVerdict: String(row.qa_verdict) }),
          ...(row.qa_evidence === null || row.qa_evidence === undefined ? {} : { qaEvidence: String(row.qa_evidence) }),
        };
      });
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
