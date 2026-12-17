import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

/**
 * Team memory is SQLite. Every statement is bound with the team the caller
 * is acting as. The team is never taken from the text being stored.
 */

export interface MemoryFact {
  id: string;
  text: string;
}

export interface TeamMemory {
  remember(team: string, text: string): Promise<MemoryFact>;
  recall(team: string, query: string): Promise<MemoryFact[]>;
  forget(team: string, id: string): Promise<{ forgotten: boolean }>;
  /** Work-item machine state. The spec file does not carry it. */
  saveMachine(team: string, identifier: string, record: string): void;
  loadMachine(team: string, identifier: string): string | undefined;
}

const TEAM_NAME = /^[a-z][a-z0-9-]{0,31}$/;

export function assertTeamName(team: string): void {
  if (!TEAM_NAME.test(team)) {
    throw new Error(`Team name is not allowed: ${team}`);
  }
}

export class SqliteTeamMemory implements TeamMemory {
  private readonly db: DatabaseSync;

  constructor(filename: string) {
    this.db = new DatabaseSync(filename);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS memories (
        id TEXT PRIMARY KEY,
        team TEXT NOT NULL,
        text TEXT NOT NULL
      )
    `);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS work_machine (
        team TEXT NOT NULL,
        identifier TEXT NOT NULL,
        record TEXT NOT NULL,
        PRIMARY KEY (team, identifier)
      )
    `);
  }

  saveMachine(team: string, identifier: string, record: string): void {
    assertTeamName(team);
    if (!/^[A-Za-z0-9-]+$/.test(identifier)) {
      throw new Error("Fix: the work item id must be a plain name.");
    }
    this.db
      .prepare(
        `INSERT INTO work_machine (team, identifier, record) VALUES (?, ?, ?)
         ON CONFLICT(team, identifier) DO UPDATE SET record = excluded.record`,
      )
      .run(team, identifier, record);
  }

  loadMachine(team: string, identifier: string): string | undefined {
    assertTeamName(team);
    const row = this.db.prepare("SELECT record FROM work_machine WHERE team = ? AND identifier = ?").get(team, identifier);
    if (!row) return undefined;
    return String(row.record);
  }

  async remember(team: string, text: string): Promise<MemoryFact> {
    assertTeamName(team);
    const trimmed = text.trim();
    if (!trimmed) {
      throw new Error("Cannot remember an empty fact");
    }
    const fact = { id: randomUUID(), text: trimmed };
    this.db.prepare("INSERT INTO memories (id, team, text) VALUES (?, ?, ?)").run(fact.id, team, fact.text);
    return fact;
  }

  async recall(team: string, query: string): Promise<MemoryFact[]> {
    assertTeamName(team);
    const needle = query.trim().toLowerCase();
    if (!needle) return [];
    const rows = this.db
      .prepare(
        "SELECT id, text FROM memories WHERE team = ? AND instr(lower(text), ?) > 0 ORDER BY id",
      )
      .all(team, needle);
    return rows.map((row) => ({ id: String(row.id), text: String(row.text) }));
  }

  async forget(team: string, id: string): Promise<{ forgotten: boolean }> {
    assertTeamName(team);
    const existing = this.db.prepare("SELECT team FROM memories WHERE id = ?").get(id);
    if (!existing || String(existing.team) !== team) {
      return { forgotten: false };
    }
    this.db.prepare("DELETE FROM memories WHERE id = ? AND team = ?").run(id, team);
    return { forgotten: true };
  }

  close(): void {
    this.db.close();
  }
}
