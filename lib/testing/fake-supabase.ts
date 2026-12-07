/**
 * A tiny in-memory stand-in for the supabase-js query builder, for tests only.
 *
 * Supports exactly the calls lib/fulfillment.ts makes: select (with count/head),
 * eq / in / is / gte / lte / lt filters, order, limit, range, maybeSingle,
 * single, insert, upsert (onConflict + ignoreDuplicates), update, delete. Selected
 * columns are ignored (whole rows come back). Unique keys can be declared per
 * table so duplicate inserts fail with Postgres 23505, like the real indexes.
 *
 * It also records every request so a test can assert on query shape (e.g.
 * that no `.in()` list exceeds a size).
 *
 * Not a general fake: if code under test starts using another builder method,
 * add it here rather than reaching for a mocking library.
 */

type Row = Record<string, unknown>;
type PgError = { code: string; message: string };

export interface RecordedCall {
  table: string;
  op: "select" | "insert" | "upsert" | "update" | "delete";
  inLists: Array<{ column: string; size: number }>;
  range?: [number, number];
}

export interface UniqueKey {
  columns: string[];
  /** Only rows where this returns true take part (a partial index). */
  where?: (row: Row) => boolean;
}

export interface FakeOptions {
  unique?: Record<string, UniqueKey[]>;
  /** Server-side max rows per response, like PostgREST's db-max-rows. */
  maxRows?: number;
  /** Fail requests matching this predicate with the returned error (once each call). */
  failWhen?: (call: { table: string; op: RecordedCall["op"]; rows?: Row[] }) => PgError | null;
}

let idCounter = 0;
const newId = () => `id-${++idCounter}`;

export class FakeSupabase {
  tables: Record<string, Row[]> = {};
  calls: RecordedCall[] = [];
  options: FakeOptions;
  constructor(options: FakeOptions = {}) {
    this.options = options;
  }

  seed(table: string, rows: Row[]): this {
    this.tables[table] = [...(this.tables[table] ?? []), ...rows.map((r) => ({ id: newId(), ...r }))];
    return this;
  }

  rows(table: string): Row[] {
    return this.tables[table] ?? [];
  }

  from(table: string) {
    return new Builder(this, table);
  }

  violatesUnique(table: string, candidate: Row, existing: Row[]): boolean {
    // Every table's `id` is its primary key.
    if (candidate.id !== undefined && existing.some((r) => r.id === candidate.id)) return true;
    for (const key of this.options.unique?.[table] ?? []) {
      if (key.where && !key.where(candidate)) continue;
      const clash = existing.some(
        (r) =>
          (!key.where || key.where(r)) &&
          key.columns.every((c) => String(r[c] ?? "") === String(candidate[c] ?? "")),
      );
      if (clash) return true;
    }
    return false;
  }
}

type Filter = (row: Row) => boolean;

class Builder implements PromiseLike<{ data: unknown; error: PgError | null; count?: number | null }> {
  private op: RecordedCall["op"] = "select";
  private filters: Filter[] = [];
  private inLists: RecordedCall["inLists"] = [];
  private orderBy: { column: string; ascending: boolean } | null = null;
  private limitN: number | null = null;
  private rangeFT: [number, number] | null = null;
  private singleMode: "maybe" | "one" | null = null;
  private countMode = false;
  private head = false;
  private payload: Row[] = [];
  private updateValues: Row = {};
  private upsertOpts: { onConflict?: string; ignoreDuplicates?: boolean } = {};
  private returning = false;
  private db: FakeSupabase;
  private table: string;

  constructor(db: FakeSupabase, table: string) {
    this.db = db;
    this.table = table;
  }

  select(_cols?: string, opts?: { count?: string; head?: boolean }) {
    if (this.op === "select") {
      this.countMode = Boolean(opts?.count);
      this.head = Boolean(opts?.head);
    } else {
      this.returning = true;
    }
    return this;
  }
  insert(rows: Row | Row[]) {
    this.op = "insert";
    this.payload = Array.isArray(rows) ? rows : [rows];
    return this;
  }
  upsert(rows: Row | Row[], opts: { onConflict?: string; ignoreDuplicates?: boolean } = {}) {
    this.op = "upsert";
    this.payload = Array.isArray(rows) ? rows : [rows];
    this.upsertOpts = opts;
    return this;
  }
  update(values: Row) {
    this.op = "update";
    this.updateValues = values;
    return this;
  }
  delete() {
    this.op = "delete";
    return this;
  }
  eq(column: string, value: unknown) {
    this.filters.push((r) => r[column] === value);
    return this;
  }
  is(column: string, value: null) {
    this.filters.push((r) => (r[column] ?? null) === value);
    return this;
  }
  in(column: string, values: unknown[]) {
    this.inLists.push({ column, size: values.length });
    const set = new Set(values);
    this.filters.push((r) => set.has(r[column]));
    return this;
  }
  gte(column: string, value: string | number) {
    this.filters.push((r) => (r[column] as string | number) >= value);
    return this;
  }
  lte(column: string, value: string | number) {
    this.filters.push((r) => (r[column] as string | number) <= value);
    return this;
  }
  lt(column: string, value: string | number) {
    this.filters.push((r) => (r[column] as string | number) < value);
    return this;
  }
  order(column: string, opts: { ascending?: boolean } = {}) {
    this.orderBy = { column, ascending: opts.ascending !== false };
    return this;
  }
  limit(n: number) {
    this.limitN = n;
    return this;
  }
  range(from: number, to: number) {
    this.rangeFT = [from, to];
    return this;
  }
  maybeSingle() {
    this.singleMode = "maybe";
    return this;
  }
  single() {
    this.singleMode = "one";
    return this;
  }

  then<T1 = { data: unknown; error: PgError | null; count?: number | null }, T2 = never>(
    onfulfilled?: ((value: { data: unknown; error: PgError | null; count?: number | null }) => T1 | PromiseLike<T1>) | null,
    onrejected?: ((reason: unknown) => T2 | PromiseLike<T2>) | null,
  ): PromiseLike<T1 | T2> {
    return Promise.resolve(this.execute()).then(onfulfilled, onrejected);
  }

  private matches(): Row[] {
    return this.db.rows(this.table).filter((r) => this.filters.every((f) => f(r)));
  }

  private execute(): { data: unknown; error: PgError | null; count?: number | null } {
    this.db.calls.push({
      table: this.table,
      op: this.op,
      inLists: this.inLists,
      range: this.rangeFT ?? undefined,
    });
    const injected = this.db.options.failWhen?.({ table: this.table, op: this.op, rows: this.payload });
    if (injected) return { data: null, error: injected };

    if (this.op === "insert" || this.op === "upsert") {
      const existing = this.db.rows(this.table);
      const toAdd: Row[] = [];
      for (const raw of this.payload) {
        const row = { id: newId(), created_at: new Date().toISOString(), ...raw };
        if (this.db.violatesUnique(this.table, row, [...existing, ...toAdd])) {
          if (this.op === "upsert" && this.upsertOpts.ignoreDuplicates) continue;
          // Statement-level atomicity: nothing from this statement is kept.
          return { data: null, error: { code: "23505", message: "duplicate key value violates unique constraint" } };
        }
        toAdd.push(row);
      }
      this.db.tables[this.table] = [...existing, ...toAdd];
      const data = this.returning ? this.shape(toAdd) : null;
      return { data, error: null };
    }

    if (this.op === "update") {
      const hit = this.matches();
      for (const r of hit) Object.assign(r, this.updateValues);
      return { data: this.returning ? hit.map((r) => ({ ...r })) : null, error: null };
    }

    if (this.op === "delete") {
      const hit = this.matches();
      const gone = new Set(hit);
      this.db.tables[this.table] = this.db.rows(this.table).filter((r) => !gone.has(r));
      return { data: this.returning ? hit.map((r) => ({ ...r })) : null, error: null };
    }

    // select
    const rows = this.matches().map((r) => ({ ...r }));
    if (this.orderBy) {
      const { column, ascending } = this.orderBy;
      rows.sort((a, b) => {
        const x = a[column] as string | number;
        const y = b[column] as string | number;
        if (x === y) return 0;
        return (x < y ? -1 : 1) * (ascending ? 1 : -1);
      });
    }
    const total = rows.length;
    if (this.countMode && this.head) return { data: null, error: null, count: total };
    return { data: this.shape(rows), error: null, count: this.countMode ? total : null };
  }

  private shape(rows: Row[]): unknown {
    let out = rows;
    if (this.rangeFT) out = out.slice(this.rangeFT[0], this.rangeFT[1] + 1);
    if (this.limitN !== null) out = out.slice(0, this.limitN);
    const max = this.db.options.maxRows;
    if (max !== undefined) out = out.slice(0, max);
    if (this.singleMode === "maybe") {
      if (out.length > 1) return null;
      return out[0] ?? null;
    }
    if (this.singleMode === "one") return out[0] ?? null;
    return out;
  }
}
