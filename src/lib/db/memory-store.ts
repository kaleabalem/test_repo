import { promises as fs } from "node:fs";
import path from "node:path";

import { withDefaults, type NewRow } from "./defaults";
import { matchesWhere, NotFoundError, type ListOptions, type Store, type Where } from "./store";
import { TABLE_ORDER, type ID, type Row, type TableName, type Tables } from "./types";

export type Dataset = { [N in TableName]: Tables[N][] };

export function emptyDataset(): Dataset {
  const out = {} as Record<string, unknown[]>;
  for (const t of TABLE_ORDER) out[t] = [];
  return out as Dataset;
}

/**
 * Demo store. Holds the whole dataset in memory, returns copies so callers cannot
 * mutate it by accident, and writes through to .data/ when the disk is writable so
 * a local demo survives restarts.
 */
export class MemoryStore implements Store {
  readonly kind = "memory" as const;
  private files = new Map<string, Uint8Array>();
  private saveTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private data: Dataset,
    private persistDir: string | null = null,
    private meta: Record<string, unknown> = {},
  ) {}

  snapshot(): Dataset {
    return structuredClone(this.data);
  }

  async list<N extends TableName>(table: N, opts: ListOptions<Row<N>> = {}): Promise<Row<N>[]> {
    let rows = (this.data[table] as Row<N>[]).filter((r) => matchesWhere(r, opts.where));
    if (opts.orderBy) {
      const key = opts.orderBy;
      const dir = opts.ascending === false ? -1 : 1;
      rows = [...rows].sort((a, b) => compare(a[key], b[key]) * dir);
    }
    if (opts.limit !== undefined) rows = rows.slice(0, opts.limit);
    return structuredClone(rows);
  }

  async get<N extends TableName>(table: N, id: ID): Promise<Row<N> | null> {
    const row = (this.data[table] as (Row<N> & { id: ID })[]).find((r) => r.id === id);
    return row ? structuredClone(row) : null;
  }

  async find<N extends TableName>(table: N, where: Where<Row<N>>): Promise<Row<N> | null> {
    const row = (this.data[table] as Row<N>[]).find((r) => matchesWhere(r, where));
    return row ? structuredClone(row) : null;
  }

  async insert<N extends TableName>(table: N, rows: NewRow<N>[]): Promise<Row<N>[]> {
    const full = rows.map((r) => withDefaults(table, structuredClone(r)));
    (this.data[table] as Row<N>[]).push(...full);
    this.scheduleSave();
    return structuredClone(full);
  }

  async update<N extends TableName>(table: N, id: ID, patch: Partial<Row<N>>): Promise<Row<N>> {
    const rows = this.data[table] as (Row<N> & { id: ID })[];
    const idx = rows.findIndex((r) => r.id === id);
    if (idx < 0) throw new NotFoundError(table, id);
    const clean: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(patch)) if (v !== undefined) clean[k] = v;
    const next = { ...rows[idx], ...structuredClone(clean) } as Row<N> & { id: ID };
    if ("updated_at" in next && !("updated_at" in clean)) {
      (next as { updated_at: string }).updated_at = new Date().toISOString();
    }
    rows[idx] = next;
    this.scheduleSave();
    return structuredClone(next);
  }

  async remove<N extends TableName>(table: N, where: Where<Row<N>>): Promise<number> {
    if (Object.keys(where).length === 0) throw new Error("remove() needs a filter");
    const rows = this.data[table] as Row<N>[];
    const keep = rows.filter((r) => !matchesWhere(r, where));
    const removed = rows.length - keep.length;
    (this.data as Record<string, unknown[]>)[table] = keep;
    if (removed) this.scheduleSave();
    return removed;
  }

  async putFile(filePath: string, bytes: Uint8Array): Promise<void> {
    this.files.set(filePath, bytes);
    if (!this.persistDir) return;
    try {
      const full = path.join(this.persistDir, "files", filePath);
      await fs.mkdir(path.dirname(full), { recursive: true });
      await fs.writeFile(full, bytes);
    } catch {
      // Read-only disk (serverless). The in-memory copy still serves this process.
    }
  }

  async getFile(filePath: string): Promise<Uint8Array | null> {
    const cached = this.files.get(filePath);
    if (cached) return cached;
    if (!this.persistDir) return null;
    try {
      return new Uint8Array(await fs.readFile(path.join(this.persistDir, "files", filePath)));
    } catch {
      return null;
    }
  }

  async removeFile(filePath: string): Promise<void> {
    this.files.delete(filePath);
    if (!this.persistDir) return;
    try {
      await fs.rm(path.join(this.persistDir, "files", filePath), { force: true });
    } catch {
      // Read-only disk (serverless). The in-memory copy is already gone.
    }
  }

  private scheduleSave() {
    if (!this.persistDir) return;
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => void this.save(), 250);
  }

  private async save() {
    if (!this.persistDir) return;
    try {
      await fs.mkdir(this.persistDir, { recursive: true });
      const tmp = path.join(this.persistDir, "demo-db.json.tmp");
      await fs.writeFile(tmp, JSON.stringify({ meta: this.meta, data: this.data }));
      await fs.rename(tmp, path.join(this.persistDir, "demo-db.json"));
    } catch {
      // Read-only disk. Nothing to do.
    }
  }
}

function compare(a: unknown, b: unknown): number {
  if (a === b) return 0;
  if (a === null || a === undefined) return 1;
  if (b === null || b === undefined) return -1;
  if (typeof a === "number" && typeof b === "number") return a - b;
  return String(a) < String(b) ? -1 : 1;
}

export async function loadPersisted(
  dir: string,
  expectedVersion: string,
): Promise<Dataset | null> {
  try {
    const raw = await fs.readFile(path.join(dir, "demo-db.json"), "utf8");
    const parsed = JSON.parse(raw) as { meta?: { version?: string }; data?: Dataset };
    if (!parsed.data || parsed.meta?.version !== expectedVersion) return null;
    const data = emptyDataset();
    for (const t of TABLE_ORDER) {
      (data as Record<string, unknown[]>)[t] = (parsed.data as Record<string, unknown[]>)[t] ?? [];
    }
    return data;
  } catch {
    return null;
  }
}
