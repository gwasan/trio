import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const DEFAULT_DATA_DIR = "/var/lib/trio";

export const MEMORY_NODE_TYPES = [
  "ProductCharter",
  "DomainRule",
  "GlossaryTerm",
  "Repository",
  "ServiceContract",
  "ApiContract",
  "Decision",
  "Squad",
] as const;

export const MEMORY_STATUSES = ["active", "superseded", "archived"] as const;

export const MEMORY_RELATIONS = ["owns", "depends_on", "implements", "constrains", "supersedes"] as const;

export type MemoryNodeType = (typeof MEMORY_NODE_TYPES)[number];
export type MemoryStatus = (typeof MEMORY_STATUSES)[number];
export type MemoryRelation = (typeof MEMORY_RELATIONS)[number];

export type MemoryNode = {
  readonly id: string;
  readonly nodeKey: string;
  readonly type: MemoryNodeType;
  readonly title: string;
  readonly content: string;
  readonly status: MemoryStatus;
  readonly team: string;
  readonly sourceRef: string;
  readonly createdAt: string;
  readonly updatedAt: string;
};

export type MemoryEdge = {
  readonly id: string;
  readonly fromId: string;
  readonly toId: string;
  readonly relation: MemoryRelation;
  readonly createdAt: string;
};

export type MemoryListQuery = {
  readonly type?: MemoryNodeType;
  readonly status?: MemoryStatus;
  readonly team?: string;
  readonly query?: string;
  readonly page?: number;
  readonly pageSize?: number;
  readonly sort?: string;
};

export type MemoryPage = {
  readonly items: readonly MemoryNode[];
  readonly total: number;
  readonly page: number;
  readonly pageSize: number;
};

export type WriteFactInput = {
  readonly nodeKey: string;
  readonly type: MemoryNodeType;
  readonly title: string;
  readonly content: string;
  readonly team: string;
  readonly sourceRef: string;
  readonly supersedesId?: string;
  readonly id?: string;
  readonly createdAt?: string;
};

export type WriteFactResult = {
  readonly node: MemoryNode;
  readonly superseded?: MemoryNode;
  readonly edge?: MemoryEdge;
};

export type MemoryTreeGroup = {
  readonly id: "charter" | "domain" | "architecture" | "squads";
  readonly title: string;
  readonly nodes: readonly MemoryNode[];
};

export type MemoryTree = {
  readonly groups: readonly MemoryTreeGroup[];
  readonly total: number;
  readonly page: number;
  readonly pageSize: number;
};

export type MemoryTimelineItem = {
  readonly node: MemoryNode;
  readonly supersededId?: string;
  readonly supersededTitle?: string;
};

export type MemoryTimeline = {
  readonly items: readonly MemoryTimelineItem[];
  readonly total: number;
  readonly page: number;
  readonly pageSize: number;
};

export type MemoryGraph = {
  readonly nodes: readonly MemoryNode[];
  readonly edges: readonly MemoryEdge[];
  readonly total: number;
  readonly page: number;
  readonly pageSize: number;
};

export type WorkspaceMemory = {
  readonly file: string;
  writeFact(input: WriteFactInput): WriteFactResult;
  getNode(id: string): MemoryNode | undefined;
  listNodes(query?: MemoryListQuery): MemoryPage;
  listEdges(query?: { readonly relation?: MemoryRelation }): MemoryEdge[];
  addEdge(input: { readonly fromId: string; readonly toId: string; readonly relation: MemoryRelation; readonly id?: string }): MemoryEdge;
  tree(query?: MemoryListQuery): MemoryTree;
  timeline(query?: MemoryListQuery): MemoryTimeline;
  graph(query?: MemoryListQuery): MemoryGraph;
  activeContext(input: { readonly team: string; readonly query?: string; readonly limit?: number }): MemoryNode[];
  archive(id: string): MemoryNode;
  purge(input: { readonly ids?: readonly string[]; readonly olderThan?: string }): { readonly deleted: number };
  inspect(): { readonly journalMode: string; readonly busyTimeout: number };
  close(): void;
};

const TEAM_NAME = /^[a-z][a-z0-9-]{0,31}$/;
const NODE_KEY = /^[a-z][a-z0-9:._/-]{0,127}$/;
const RECORD_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const TYPE_SET = new Set<string>(MEMORY_NODE_TYPES);
const STATUS_SET = new Set<string>(MEMORY_STATUSES);
const RELATION_SET = new Set<string>(MEMORY_RELATIONS);

const TREE_GROUPS: readonly { id: MemoryTreeGroup["id"]; title: string; types: readonly MemoryNodeType[] }[] = [
  { id: "charter", title: "Product & Charter", types: ["ProductCharter"] },
  { id: "domain", title: "Domain & Glossary", types: ["DomainRule", "GlossaryTerm"] },
  { id: "architecture", title: "Architecture & Contracts", types: ["Repository", "ServiceContract", "ApiContract"] },
  { id: "squads", title: "Squads & Rules", types: ["Squad", "Decision"] },
];

function asRow(row: unknown): Record<string, unknown> {
  if (typeof row !== "object" || row === null) return {};
  return row as Record<string, unknown>;
}

function nowIso(value: string | undefined): string {
  return value !== undefined && value !== "" ? value : new Date().toISOString();
}

function requireId(value: string | undefined): string {
  const id = value !== undefined && value !== "" ? value : randomUUID();
  if (!RECORD_ID.test(id)) throw new Error("Fix: the record id is not allowed.");
  return id;
}

function assertTeam(team: string): void {
  if (!TEAM_NAME.test(team)) throw new Error("Fix: the team name is not allowed.");
}

function assertType(type: string): asserts type is MemoryNodeType {
  if (!TYPE_SET.has(type)) throw new Error("Fix: the memory node type is not allowed.");
}

function assertStatus(status: string): asserts status is MemoryStatus {
  if (!STATUS_SET.has(status)) throw new Error("Fix: the memory status is not allowed.");
}

function assertRelation(relation: string): asserts relation is MemoryRelation {
  if (!RELATION_SET.has(relation)) throw new Error("Fix: the memory relation is not allowed.");
}

function pageOf(query: MemoryListQuery | undefined): { page: number; pageSize: number; offset: number } {
  const page = query?.page !== undefined && Number.isInteger(query.page) && query.page > 0 ? query.page : 1;
  const rawSize = query?.pageSize !== undefined && Number.isInteger(query.pageSize) && query.pageSize > 0 ? query.pageSize : 20;
  const pageSize = Math.min(rawSize, 100);
  return { page, pageSize, offset: (page - 1) * pageSize };
}

function nodeFromRow(raw: unknown): MemoryNode {
  const row = asRow(raw);
  const type = String(row.type);
  const status = String(row.status);
  assertType(type);
  assertStatus(status);
  return {
    id: String(row.id),
    nodeKey: String(row.node_key),
    type,
    title: String(row.title),
    content: String(row.content),
    status,
    team: String(row.team),
    sourceRef: String(row.source_ref),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function edgeFromRow(raw: unknown): MemoryEdge {
  const row = asRow(raw);
  const relation = String(row.relation);
  assertRelation(relation);
  return {
    id: String(row.id),
    fromId: String(row.from_id),
    toId: String(row.to_id),
    relation,
    createdAt: String(row.created_at),
  };
}

export function workspaceMemoryPath(dataDir?: string): string {
  const root = dataDir !== undefined && dataDir !== "" ? dataDir : process.env.TRIO_DATA_DIR || DEFAULT_DATA_DIR;
  return join(root, "workspace-memory.sqlite");
}

function filterSql(query: MemoryListQuery | undefined): { where: string; params: Array<string | number> } {
  const clauses: string[] = [];
  const params: Array<string | number> = [];
  if (query?.type !== undefined) {
    assertType(query.type);
    clauses.push("type = ?");
    params.push(query.type);
  }
  if (query?.status !== undefined) {
    assertStatus(query.status);
    clauses.push("status = ?");
    params.push(query.status);
  }
  if (query?.team !== undefined && query.team !== "") {
    assertTeam(query.team);
    clauses.push("team = ?");
    params.push(query.team);
  }
  if (query?.query !== undefined && query.query.trim() !== "") {
    clauses.push("(instr(lower(title), ?) > 0 OR instr(lower(content), ?) > 0 OR instr(lower(node_key), ?) > 0)");
    const needle = query.query.trim().toLowerCase();
    params.push(needle, needle, needle);
  }
  return { where: clauses.length === 0 ? "" : `WHERE ${clauses.join(" AND ")}`, params };
}

export function openWorkspaceMemory(options: { readonly dataDir?: string } = {}): WorkspaceMemory {
  const file = workspaceMemoryPath(options.dataDir);
  mkdirSync(join(file, ".."), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_nodes (
      id TEXT PRIMARY KEY,
      node_key TEXT NOT NULL,
      type TEXT NOT NULL,
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      status TEXT NOT NULL,
      team TEXT NOT NULL,
      source_ref TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS memory_edges (
      id TEXT PRIMARY KEY,
      from_id TEXT NOT NULL,
      to_id TEXT NOT NULL,
      relation TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS memory_nodes_key_status ON memory_nodes (node_key, status);
    CREATE INDEX IF NOT EXISTS memory_nodes_status_type_team ON memory_nodes (status, type, team);
    CREATE INDEX IF NOT EXISTS memory_nodes_updated ON memory_nodes (updated_at, id);
    CREATE INDEX IF NOT EXISTS memory_edges_from ON memory_edges (from_id);
    CREATE INDEX IF NOT EXISTS memory_edges_to ON memory_edges (to_id);
    CREATE INDEX IF NOT EXISTS memory_edges_relation ON memory_edges (relation);
  `);

  const getById = db.prepare("SELECT * FROM memory_nodes WHERE id = ?");
  const getActiveByKey = db.prepare("SELECT * FROM memory_nodes WHERE node_key = ? AND status = 'active' ORDER BY updated_at DESC, id DESC");

  function readNode(id: string): MemoryNode | undefined {
    const row = getById.get(id);
    return row === undefined ? undefined : nodeFromRow(row);
  }

  function listFiltered(query: MemoryListQuery | undefined, unbounded: boolean): MemoryPage {
    const { where, params } = filterSql(query);
    const paging = pageOf(query);
    const totalRow = db.prepare(`SELECT COUNT(*) AS n FROM memory_nodes ${where}`).get(...params);
    const total = Number(asRow(totalRow).n ?? 0);
    const order = query?.sort === "oldest" ? "updated_at ASC, id ASC" : "updated_at DESC, id DESC";
    const sql = unbounded
      ? `SELECT * FROM memory_nodes ${where} ORDER BY ${order}`
      : `SELECT * FROM memory_nodes ${where} ORDER BY ${order} LIMIT ? OFFSET ?`;
    const rows = unbounded ? db.prepare(sql).all(...params) : db.prepare(sql).all(...params, paging.pageSize, paging.offset);
    return {
      items: rows.map((row) => nodeFromRow(row)),
      total,
      page: paging.page,
      pageSize: paging.pageSize,
    };
  }

  return {
    file,
    writeFact(input) {
      assertTeam(input.team);
      assertType(input.type);
      if (!NODE_KEY.test(input.nodeKey)) throw new Error("Fix: the memory node key is not allowed.");
      const title = input.title.trim();
      const content = input.content.trim();
      const sourceRef = input.sourceRef.trim();
      if (title === "" || content === "" || sourceRef === "") throw new Error("Fix: memory title, content, and source are required.");
      const createdAt = nowIso(input.createdAt);
      const id = requireId(input.id);
      db.exec("BEGIN IMMEDIATE");
      try {
        let previous: MemoryNode | undefined;
        if (input.supersedesId !== undefined && input.supersedesId !== "") {
          previous = readNode(input.supersedesId);
          if (previous === undefined) throw new Error("Fix: the superseded memory node is missing.");
        } else {
          const active = getActiveByKey.get(input.nodeKey);
          if (active !== undefined) previous = nodeFromRow(active);
        }
        if (previous !== undefined && previous.status === "active" && previous.title === title && previous.content === content && previous.type === input.type) {
          db.exec("COMMIT");
          return { node: previous };
        }
        db.prepare(
          `INSERT INTO memory_nodes (id, node_key, type, title, content, status, team, source_ref, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)`,
        ).run(id, input.nodeKey, input.type, title, content, input.team, sourceRef, createdAt, createdAt);
        let edge: MemoryEdge | undefined;
        let superseded: MemoryNode | undefined;
        if (previous !== undefined && previous.status === "active" && previous.id !== id) {
          db.prepare("UPDATE memory_nodes SET status = 'superseded', updated_at = ? WHERE id = ?").run(createdAt, previous.id);
          const edgeId = requireId(undefined);
          db.prepare("INSERT INTO memory_edges (id, from_id, to_id, relation, created_at) VALUES (?, ?, ?, 'supersedes', ?)").run(
            edgeId,
            id,
            previous.id,
            createdAt,
          );
          superseded = { ...previous, status: "superseded", updatedAt: createdAt };
          edge = { id: edgeId, fromId: id, toId: previous.id, relation: "supersedes", createdAt };
        }
        db.exec("COMMIT");
        const node = readNode(id);
        if (node === undefined) throw new Error("Fix: the memory node was not stored.");
        return {
          node,
          ...(superseded === undefined ? {} : { superseded }),
          ...(edge === undefined ? {} : { edge }),
        };
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    getNode(id) {
      return readNode(id);
    },
    listNodes(query) {
      return listFiltered(query, false);
    },
    listEdges(query) {
      if (query?.relation !== undefined) {
        assertRelation(query.relation);
        return db.prepare("SELECT * FROM memory_edges WHERE relation = ? ORDER BY created_at, id").all(query.relation).map((row) => edgeFromRow(row));
      }
      return db.prepare("SELECT * FROM memory_edges ORDER BY created_at, id").all().map((row) => edgeFromRow(row));
    },
    addEdge(input) {
      assertRelation(input.relation);
      if (readNode(input.fromId) === undefined || readNode(input.toId) === undefined) {
        throw new Error("Fix: a memory edge must name two stored nodes.");
      }
      const edge: MemoryEdge = {
        id: requireId(input.id),
        fromId: input.fromId,
        toId: input.toId,
        relation: input.relation,
        createdAt: nowIso(undefined),
      };
      db.prepare("INSERT INTO memory_edges (id, from_id, to_id, relation, created_at) VALUES (?, ?, ?, ?, ?)").run(
        edge.id,
        edge.fromId,
        edge.toId,
        edge.relation,
        edge.createdAt,
      );
      return edge;
    },
    tree(query) {
      const listed = listFiltered(query, false);
      return {
        groups: TREE_GROUPS.map((group) => ({
          id: group.id,
          title: group.title,
          nodes: listed.items.filter((node) => group.types.includes(node.type)),
        })),
        total: listed.total,
        page: listed.page,
        pageSize: listed.pageSize,
      };
    },
    timeline(query) {
      const listed = listFiltered(query, false);
      const edges = db.prepare("SELECT * FROM memory_edges WHERE relation = 'supersedes'").all().map((row) => edgeFromRow(row));
      const byFrom = new Map(edges.map((edge) => [edge.fromId, edge]));
      return {
        items: listed.items.map((node) => {
          const edge = byFrom.get(node.id);
          const previous = edge === undefined ? undefined : readNode(edge.toId);
          return {
            node,
            ...(previous === undefined ? {} : { supersededId: previous.id, supersededTitle: previous.title }),
          };
        }),
        total: listed.total,
        page: listed.page,
        pageSize: listed.pageSize,
      };
    },
    graph(query) {
      const listed = listFiltered({ status: "active", ...query }, false);
      const matched = listFiltered({ status: "active", ...query }, true);
      const ids = new Set(matched.items.map((node) => node.id));
      const edges = db
        .prepare("SELECT * FROM memory_edges ORDER BY created_at, id")
        .all()
        .map((row) => edgeFromRow(row))
        .filter((edge) => ids.has(edge.fromId) && ids.has(edge.toId));
      return { nodes: listed.items, edges, total: listed.total, page: listed.page, pageSize: listed.pageSize };
    },
    activeContext(input) {
      assertTeam(input.team);
      const limit = input.limit !== undefined && Number.isInteger(input.limit) && input.limit > 0 ? Math.min(input.limit, 24) : 12;
      const needle = (input.query ?? "").trim().toLowerCase();
      const rows = db.prepare("SELECT * FROM memory_nodes WHERE status = 'active' ORDER BY updated_at DESC, id DESC").all().map((row) => nodeFromRow(row));
      const ranked = rows
        .map((node) => {
          const hay = `${node.title} ${node.content} ${node.nodeKey}`.toLowerCase();
          const queryHit = needle === "" ? 0 : hay.includes(needle) ? 2 : needle.split(/\s+/).some((part) => part.length > 2 && hay.includes(part)) ? 1 : 0;
          const teamHit = node.team === input.team ? 1 : 0;
          return { node, score: queryHit * 4 + teamHit };
        })
        .filter((item) => needle === "" || item.score >= 4)
        .sort((left, right) => right.score - left.score || right.node.updatedAt.localeCompare(left.node.updatedAt));
      return ranked.slice(0, limit).map((item) => item.node);
    },
    archive(id) {
      const node = readNode(id);
      if (node === undefined) throw new Error("Fix: the memory node is missing.");
      const updatedAt = nowIso(undefined);
      db.prepare("UPDATE memory_nodes SET status = 'archived', updated_at = ? WHERE id = ?").run(updatedAt, id);
      const archived = readNode(id);
      if (archived === undefined) throw new Error("Fix: the memory node is missing.");
      return archived;
    },
    purge(input) {
      const ids = new Set(input.ids ?? []);
      const cutoff = input.olderThan;
      const rows = db.prepare("SELECT * FROM memory_nodes WHERE status IN ('archived', 'superseded')").all().map((row) => nodeFromRow(row));
      const remove = rows.filter((node) => {
        if (ids.size > 0 && ids.has(node.id)) return true;
        if (cutoff !== undefined && cutoff !== "" && node.updatedAt <= cutoff) return true;
        return false;
      });
      if (ids.size > 0 && cutoff === undefined) {
        for (const id of ids) {
          const node = readNode(id);
          if (node !== undefined && node.status === "active") throw new Error("Fix: purge only archived or superseded memory nodes.");
        }
      }
      db.exec("BEGIN IMMEDIATE");
      try {
        for (const node of remove) {
          db.prepare("DELETE FROM memory_edges WHERE from_id = ? OR to_id = ?").run(node.id, node.id);
          db.prepare("DELETE FROM memory_nodes WHERE id = ?").run(node.id);
        }
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
      return { deleted: remove.length };
    },
    inspect() {
      const journal = asRow(db.prepare("PRAGMA journal_mode").get());
      const timeout = asRow(db.prepare("PRAGMA busy_timeout").get());
      return {
        journalMode: String(journal.journal_mode ?? ""),
        busyTimeout: Number(timeout.timeout ?? timeout.busy_timeout ?? 0),
      };
    },
    close() {
      db.close();
    },
  };
}

export function memoryNodeKeyFromText(text: string): string {
  const slug = text
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return `decision:${slug === "" ? "note" : slug}`;
}
