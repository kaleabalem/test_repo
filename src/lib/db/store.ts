import type { NewRow } from "./defaults";
import type { ID, Row, TableName } from "./types";

/**
 * Equality filter. A scalar means `=`, an array means `IN`, null means `IS NULL`.
 * (Array-typed columns cannot be filtered; load and filter in code instead.)
 */
export type Where<T> = { [K in keyof T]?: T[K] | NonNullable<T[K]>[] | null };

export interface ListOptions<T> {
  where?: Where<T>;
  orderBy?: keyof T & string;
  ascending?: boolean;
  limit?: number;
}

/**
 * The one data-access interface. Two implementations:
 *   - SupabaseStore: Postgres through the signed-in user's session, so RLS applies.
 *   - MemoryStore: seeded demo data, persisted to .data/ when the disk is writable.
 * Business logic never talks to either directly; it calls `db()`.
 */
export interface Store {
  readonly kind: "supabase" | "memory";

  list<N extends TableName>(table: N, opts?: ListOptions<Row<N>>): Promise<Row<N>[]>;
  get<N extends TableName>(table: N, id: ID): Promise<Row<N> | null>;
  /** First row matching the filter, or null. */
  find<N extends TableName>(table: N, where: Where<Row<N>>): Promise<Row<N> | null>;
  insert<N extends TableName>(table: N, rows: NewRow<N>[]): Promise<Row<N>[]>;
  update<N extends TableName>(table: N, id: ID, patch: Partial<Row<N>>): Promise<Row<N>>;
  /**
   * Delete matching rows and return how many were removed. Only for derived data
   * that is recomputed (matches, alerts, draft batches). Source records are never
   * deleted by the application.
   */
  remove<N extends TableName>(table: N, where: Where<Row<N>>): Promise<number>;

  putFile(path: string, bytes: Uint8Array, mimeType: string): Promise<void>;
  getFile(path: string): Promise<Uint8Array | null>;
  /**
   * Delete a stored file. Only for files that are not source records: a staged
   * upload that has been filed (or refused) and system check files. A missing
   * file is not an error.
   */
  removeFile(path: string): Promise<void>;
}

export class NotFoundError extends Error {
  constructor(table: string, id: string) {
    super(`${table} ${id} not found`);
    this.name = "NotFoundError";
  }
}

export function matchesWhere<T extends object>(row: T, where?: Where<T>): boolean {
  if (!where) return true;
  for (const key of Object.keys(where) as (keyof T)[]) {
    const want = where[key];
    if (want === undefined) continue;
    const have = row[key];
    if (want === null) {
      if (have !== null && have !== undefined) return false;
    } else if (Array.isArray(want)) {
      if (!(want as unknown[]).includes(have)) return false;
    } else if (have !== want) {
      return false;
    }
  }
  return true;
}
