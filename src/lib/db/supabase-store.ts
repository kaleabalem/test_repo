import type { SupabaseClient } from "@supabase/supabase-js";

import { withDefaults, type NewRow } from "./defaults";
import { NotFoundError, type ListOptions, type Store, type Where } from "./store";
import type { ID, Row, TableName } from "./types";

const PAGE = 1000; // PostgREST max_rows
const IN_CHUNK = 150; // keep IN lists well inside URL limits
const INSERT_CHUNK = 500;
const BUCKET = "documents";

/**
 * Postgres through the signed-in user's Supabase session. Row-Level Security
 * applies to every call: this class never uses the secret key.
 */
export class SupabaseStore implements Store {
  readonly kind = "supabase" as const;

  constructor(private client: SupabaseClient) {}

  async list<N extends TableName>(table: N, opts: ListOptions<Row<N>> = {}): Promise<Row<N>[]> {
    // A long IN list is split into several queries so the request URL stays short.
    const where = opts.where ?? {};
    const bigKey = Object.keys(where).find((k) => {
      const v = (where as Record<string, unknown>)[k];
      return Array.isArray(v) && v.length > IN_CHUNK;
    });
    if (bigKey) {
      const values = (where as Record<string, unknown[]>)[bigKey];
      const out: Row<N>[] = [];
      for (let i = 0; i < values.length; i += IN_CHUNK) {
        const part = { ...where, [bigKey]: values.slice(i, i + IN_CHUNK) } as Where<Row<N>>;
        out.push(...(await this.listPaged(table, { ...opts, where: part, limit: undefined })));
      }
      return finalize(out, opts);
    }
    return this.listPaged(table, opts);
  }

  private async listPaged<N extends TableName>(
    table: N,
    opts: ListOptions<Row<N>>,
  ): Promise<Row<N>[]> {
    const out: Row<N>[] = [];
    let from = 0;
    for (;;) {
      const want = opts.limit !== undefined ? Math.min(PAGE, opts.limit - out.length) : PAGE;
      if (want <= 0) break;
      let q = this.client.from(table).select("*");
      q = applyWhere(q, opts.where);
      if (opts.orderBy) q = q.order(opts.orderBy, { ascending: opts.ascending !== false });
      // A unique tiebreaker keeps pages stable.
      q = q.order("id", { ascending: true });
      const { data, error } = await q.range(from, from + want - 1);
      if (error) throw dbError(table, "select", error);
      out.push(...((data ?? []) as Row<N>[]));
      if (!data || data.length < want) break;
      from += want;
    }
    return out;
  }

  async get<N extends TableName>(table: N, id: ID): Promise<Row<N> | null> {
    const { data, error } = await this.client.from(table).select("*").eq("id", id).maybeSingle();
    if (error) throw dbError(table, "select", error);
    return (data as Row<N> | null) ?? null;
  }

  async find<N extends TableName>(table: N, where: Where<Row<N>>): Promise<Row<N> | null> {
    const rows = await this.list(table, { where, limit: 1 });
    return rows[0] ?? null;
  }

  async insert<N extends TableName>(table: N, rows: NewRow<N>[]): Promise<Row<N>[]> {
    if (rows.length === 0) return [];
    const full = rows.map((r) => withDefaults(table, r));
    const out: Row<N>[] = [];
    for (let i = 0; i < full.length; i += INSERT_CHUNK) {
      const { data, error } = await this.client
        .from(table)
        .insert(full.slice(i, i + INSERT_CHUNK) as never)
        .select("*");
      if (error) throw dbError(table, "insert", error);
      out.push(...((data ?? []) as Row<N>[]));
    }
    return out;
  }

  async update<N extends TableName>(table: N, id: ID, patch: Partial<Row<N>>): Promise<Row<N>> {
    const clean: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(patch)) if (v !== undefined && k !== "id") clean[k] = v;
    const { data, error } = await this.client
      .from(table)
      .update(clean as never)
      .eq("id", id)
      .select("*")
      .maybeSingle();
    if (error) throw dbError(table, "update", error);
    if (!data) throw new NotFoundError(table, id);
    return data as Row<N>;
  }

  async remove<N extends TableName>(table: N, where: Where<Row<N>>): Promise<number> {
    if (Object.keys(where).length === 0) throw new Error("remove() needs a filter");
    let q = this.client.from(table).delete({ count: "exact" });
    q = applyWhere(q, where);
    const { error, count } = await q;
    if (error) throw dbError(table, "delete", error);
    return count ?? 0;
  }

  async putFile(path: string, bytes: Uint8Array, mimeType: string): Promise<void> {
    const { error } = await this.client.storage
      .from(BUCKET)
      .upload(path, bytes, { contentType: mimeType, upsert: true });
    if (error) throw new Error(`Storage upload failed: ${error.message}`);
  }

  async getFile(path: string): Promise<Uint8Array | null> {
    const { data, error } = await this.client.storage.from(BUCKET).download(path);
    if (error || !data) return null;
    return new Uint8Array(await data.arrayBuffer());
  }

  async removeFile(path: string): Promise<void> {
    const { error } = await this.client.storage.from(BUCKET).remove([path]);
    if (error) throw new Error(`Storage delete failed: ${error.message}`);
  }
}

// The query builder types are deeply generic; a minimal structural type keeps this readable.
type Filterable<Q> = {
  eq(column: string, value: unknown): Q;
  in(column: string, values: readonly unknown[]): Q;
  is(column: string, value: null): Q;
};

function applyWhere<Q extends Filterable<Q>, T>(query: Q, where?: Where<T>): Q {
  if (!where) return query;
  let q = query;
  for (const [key, value] of Object.entries(where)) {
    if (value === undefined) continue;
    if (value === null) q = q.is(key, null);
    else if (Array.isArray(value)) q = q.in(key, value);
    else q = q.eq(key, value);
  }
  return q;
}

function finalize<T>(rows: T[], opts: ListOptions<T>): T[] {
  let out = rows;
  if (opts.orderBy) {
    const key = opts.orderBy;
    const dir = opts.ascending === false ? -1 : 1;
    out = [...out].sort((a, b) => {
      const av = a[key];
      const bv = b[key];
      if (av === bv) return 0;
      if (av === null || av === undefined) return 1;
      if (bv === null || bv === undefined) return -1;
      if (typeof av === "number" && typeof bv === "number") return (av - bv) * dir;
      return (String(av) < String(bv) ? -1 : 1) * dir;
    });
  }
  return opts.limit !== undefined ? out.slice(0, opts.limit) : out;
}

function dbError(table: string, op: string, error: { message: string; code?: string }): Error {
  const err = new Error(`Database ${op} on ${table} failed: ${error.message}`);
  (err as Error & { code?: string }).code = error.code;
  return err;
}
