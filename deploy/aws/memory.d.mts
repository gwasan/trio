export interface MemoryStore {
  close(): void;
}

export function openMemory(file: string): MemoryStore;
export function remember(db: MemoryStore, team: string, text: string): void;
export function recall(db: MemoryStore, team: string, query: string): string[];
export function forget(db: MemoryStore, team: string, text: string): void;
export function start(port: number, file: string): unknown;
