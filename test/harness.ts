/**
 * Simulated Cloudflare bindings on node:sqlite, for the tests:
 *   FakeD1   — D1Database (prepare/bind/first/all/run/raw, atomic batch)
 *   FakeNS   — DurableObjectNamespace of the REAL SiteStore class, each object
 *              backed by its own in-memory SQLite (a fake ctx.storage)
 * Both are real SQLite, so every statement the workers send actually runs.
 */
// @ts-ignore — node:sqlite types may be missing from the installed @types
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { SiteStore } from '../shared/sitestore';

type Row = Record<string, unknown>;

const bindable = (v: unknown) => (v === undefined ? null : typeof v === 'boolean' ? (v ? 1 : 0) : v);

function runOne(db: DatabaseSync, sql: string, params: unknown[]): { results: Row[]; meta: { changes: number; last_row_id: number; rows_read: number; rows_written: number } } {
  const st = db.prepare(sql);
  const results = st.all(...params.map(bindable)) as Row[];
  const ch = db.prepare('SELECT changes() AS c, last_insert_rowid() AS r').get() as { c: number; r: number };
  const write = !/^\s*(SELECT|WITH|PRAGMA)\b/i.test(sql);
  return { results: results.map((r) => ({ ...r })), meta: { changes: write ? Number(ch.c) : 0, last_row_id: Number(ch.r), rows_read: 0, rows_written: write ? Number(ch.c) : 0 } };
}

export class FakeD1 {
  statements = 0;
  constructor(readonly db: DatabaseSync = new DatabaseSync(':memory:')) {}
  prepare(sql: string) { return new FakeStmt(this, sql, []); }
  async batch(stmts: FakeStmt[]) {
    this.db.exec('BEGIN');
    try {
      const out = stmts.map((s) => s.exec());
      this.db.exec('COMMIT');
      return out;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
  async exec(sql: string) { this.db.exec(sql); }
}

class FakeStmt {
  constructor(readonly d1: FakeD1, readonly sql: string, readonly params: unknown[]) {}
  bind(...p: unknown[]) { return new FakeStmt(this.d1, this.sql, p); }
  exec() { this.d1.statements++; return { success: true, ...runOne(this.d1.db, this.sql, this.params) }; }
  async all() { return this.exec(); }
  async run() { return this.exec(); }
  async first(col?: string) { const r = this.exec().results[0]; return r ? (col ? r[col] ?? null : r) : null; }
  async raw() { return this.exec().results.map((r) => Object.values(r)); }
}

/** A D1 with the full canonical schema (shared/schema.sql). */
export function freshD1(): FakeD1 {
  const d1 = new FakeD1();
  d1.db.exec(readFileSync(`${process.env.PVUV_ROOT}/shared/schema.sql`, 'utf8'));
  return d1;
}

// ---------------------------------------------------------------------------
// Durable Objects
// ---------------------------------------------------------------------------

class FakeStorage {
  holder: { db: DatabaseSync };
  sql: { exec: (q: string, ...p: unknown[]) => unknown; readonly databaseSize: number };
  constructor() {
    const holder = { db: new DatabaseSync(':memory:') };
    this.holder = holder;
    this.sql = {
      exec(q: string, ...p: unknown[]) {
        const r = runOne(holder.db, q, p);
        return { toArray: () => r.results, rowsRead: r.meta.rows_read, rowsWritten: r.meta.rows_written, one: () => r.results[0] };
      },
      get databaseSize() {
        const a = holder.db.prepare('PRAGMA page_count').get() as { page_count: number };
        const b = holder.db.prepare('PRAGMA page_size').get() as { page_size: number };
        return a.page_count * b.page_size;
      },
    };
  }
  transactionSync<T>(fn: () => T): T {
    this.holder.db.exec('BEGIN');
    try { const r = fn(); this.holder.db.exec('COMMIT'); return r; } catch (e) { this.holder.db.exec('ROLLBACK'); throw e; }
  }
  async deleteAll() { this.holder.db = new DatabaseSync(':memory:'); }
}

export class FakeNS {
  objects = new Map<string, { obj: SiteStore; storage: FakeStorage }>();
  calls = 0;
  idFromName(n: string) { return n; }
  get(id: string) {
    let o = this.objects.get(id);
    if (!o) {
      const storage = new FakeStorage();
      const ctx = { storage, blockConcurrencyWhile: (fn: () => unknown) => fn() };
      o = { obj: new SiteStore(ctx as never, {}), storage };
      this.objects.set(id, o);
    }
    const obj = o.obj;
    const clone = <T>(v: T): T => structuredClone(v); // RPC copies arguments and results
    return {
      query: async (list: unknown) => { this.calls++; return clone(await obj.query(clone(list) as never)); },
      ingest: async (rows: unknown, eng: number) => { this.calls++; return clone(await obj.ingest(clone(rows) as never, eng)); },
      size: async () => obj.size(),
      wipe: async () => obj.wipe(),
    };
  }
  /** direct SQL against one object's database (assertions only) */
  sql(id: string, q: string, ...p: unknown[]): Row[] {
    this.get(id);
    return runOne(this.objects.get(id)!.storage.holder.db, q, p).results;
  }
}

// ---------------------------------------------------------------------------
// tiny test runner
// ---------------------------------------------------------------------------

export function suite() {
  let failed = 0;
  const pending: Array<[string, () => unknown]> = [];
  return {
    test(name: string, fn: () => unknown) { pending.push([name, fn]); },
    async run(): Promise<number> {
      for (const [name, fn] of pending) {
        try { await fn(); console.log(`  ok   ${name}`); } catch (e) { failed++; console.log(`  FAIL ${name}\n       ${(e as Error)?.stack?.split('\n').slice(0, 6).join('\n       ') ?? e}`); }
      }
      return failed;
    },
  };
}

export function eq(a: unknown, b: unknown, msg = '') {
  const sa = JSON.stringify(a);
  const sb = JSON.stringify(b);
  if (sa !== sb) {
    let i = 0;
    while (i < sa.length && sa[i] === sb[i]) i++;
    throw new Error(`${msg} differ at ${i}:\n  got:  …${sa.slice(Math.max(0, i - 80), i + 120)}\n  want: …${sb.slice(Math.max(0, i - 80), i + 120)}`);
  }
}
export function ok(c: unknown, msg: string) { if (!c) throw new Error(msg); }
