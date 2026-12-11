/**
 * Where a site's analytics live, and a D1-compatible client for the per-site
 * store (docs/scaling-plan.zh-CN.md, docs/SCALING.md).
 *
 * One D1 database executes one query at a time for the whole deployment, so a
 * single busy site used to slow ingestion and dashboards for every site, and
 * all sites shared one 10 GB ceiling. A site can now be moved into its OWN
 * SQLite-backed Durable Object (class SiteStore, exported by the consumer
 * worker): its raw events, sessions, identities, visitor profiles and daily
 * rollups live there, with exactly the same tables and columns. Everything
 * else — sites, users, tokens, funnels, settings, cluster flags, anomaly
 * reports and a COPY of every site's rollups for cross-site views — stays in D1.
 *
 * The query code does not change: `siteDb(env, siteId)` hands back something
 * with D1's API (prepare/bind/first/all/run/raw, batch). For a site still in
 * D1 it is env.DB itself. For a moved site it is a RoutedDb that sends each
 * statement to the store when it names a per-site table and to D1 otherwise,
 * and refuses a statement that names both (it could not run in either place).
 *
 * Modes (sites.store):
 *   d1      — default. Reads and writes in D1.
 *   d1>do   — moving to the store: writes go to BOTH, reads stay in D1 while
 *             the cron mover copies history across (shared/storemove.ts).
 *   do      — reads and writes in the store.
 *   do>d1   — moving back: writes to both, reads from the store until copied.
 * Every isolate caches a site's mode for MODE_TTL_MS, so a mode change is seen
 * everywhere within that time; the mover waits that long before relying on it.
 */

import { STORE_TABLES } from './store-schema';

export type StoreMode = 'd1' | 'd1>do' | 'do' | 'do>d1';
export const STORE_MODES: readonly StoreMode[] = ['d1', 'd1>do', 'do', 'do>d1'];

/** Where reads (and cron jobs) go. */
export const primaryOf = (m: StoreMode): 'd1' | 'do' => (m === 'do' || m === 'do>d1' ? 'do' : 'd1');
/** Which stores the consumer writes. */
export const writesD1 = (m: StoreMode) => m !== 'do';
export const writesDo = (m: StoreMode) => m !== 'd1';

export const MODE_TTL_MS = 60_000;

export interface Q { sql: string; params: unknown[] }
export interface QMeta { changes: number; last_row_id: number; rows_read: number; rows_written: number }
export interface QResult { results: Record<string, unknown>[]; meta: QMeta }

/** What the SiteStore Durable Object exposes over RPC (see shared/sitestore.ts). */
export interface SiteStoreRpc {
  query(list: Q[]): Promise<QResult[]>;
  ingest(rows: unknown[], engagedMs: number): Promise<{ fresh: number; rows_written: number }>;
  size(): Promise<number>;
  wipe(): Promise<void>;
}

export interface StoreEnv {
  DB: D1Database;
  /** Durable Object namespace of class SiteStore. Absent on an older config:
   *  every site then behaves as mode d1. */
  SITE_STORE?: DurableObjectNamespace;
}

export const isReadSql = (sql: string) =>
  /^\s*(SELECT|WITH|PRAGMA)\b/i.test(sql) && !/\b(INSERT|UPDATE|DELETE|REPLACE)\b/i.test(sql);

// ---------------------------------------------------------------------------
// routing: which store a statement belongs to
// ---------------------------------------------------------------------------

const STORE_TABLE_SET = new Set<string>(STORE_TABLES);
/** D1-only tables. A statement naming one of these and a per-site table can run nowhere. */
const D1_TABLES = new Set([
  'sites', 'users', 'api_tokens', 'funnels', 'instance_settings', 'cluster_flags',
  'anomaly_reports', 'ai_reports', 'rollup_edge_daily', 'rollup_edge_agent_daily',
  'site_store_moves', 'd1_migrations',
]);

const NAME_RES = [
  /\b(?:FROM|JOIN|INTO|UPDATE|TABLE|EXISTS)\s+["`[]?([A-Za-z_][A-Za-z0-9_]*)/gi,
  /\bON\s+["`[]?([A-Za-z_][A-Za-z0-9_]*)\s*\(/gi,          // CREATE INDEX … ON t(
  /\bPRAGMA\s+\w+\s*\(\s*["`[]?([A-Za-z_][A-Za-z0-9_]*)/gi, // PRAGMA table_info(t)
];

/** Tables a statement names (lower-cased). CTE and alias names are included
 *  too; they are simply neither per-site nor D1-only. */
export function tablesIn(sql: string): Set<string> {
  const out = new Set<string>();
  for (const re of NAME_RES) {
    re.lastIndex = 0;
    for (let m = re.exec(sql); m; m = re.exec(sql)) out.add(m[1].toLowerCase());
  }
  return out;
}

export const isStoreTable = (name: string) =>
  /^events_\d{6}$/.test(name) || STORE_TABLE_SET.has(name) || name === 'sqlite_master';

const routeCache = new Map<string, 'store' | 'd1'>();

/** 'store' when the statement names a per-site table, 'd1' otherwise. Throws
 *  when it names both a per-site and a D1-only table. */
export function routeOf(sql: string): 'store' | 'd1' {
  const hit = routeCache.get(sql);
  if (hit) return hit;
  const names = tablesIn(sql);
  let store = false;
  let d1 = '';
  for (const n of names) {
    if (isStoreTable(n)) store = true;
    else if (D1_TABLES.has(n)) d1 = n;
  }
  if (store && d1) {
    throw new Error(`store routing: one statement names both a per-site table and the D1 table "${d1}" — split it: ${sql.replace(/\s+/g, ' ').slice(0, 160)}`);
  }
  const r = store ? 'store' : 'd1';
  if (routeCache.size > 2000) routeCache.clear();
  routeCache.set(sql, r);
  return r;
}

// ---------------------------------------------------------------------------
// D1-compatible client for one SiteStore object
// ---------------------------------------------------------------------------

function bindable(v: unknown): unknown {
  if (v === undefined) return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  return v;
}

type Runner = (list: Q[]) => Promise<QResult[]>;

class StoreStatement {
  constructor(readonly run_: Runner, readonly sql: string, readonly params: unknown[] = []) {}
  bind(...params: unknown[]) { return new StoreStatement(this.run_, this.sql, params.map(bindable)); }
  async first<T = Record<string, unknown>>(col?: string): Promise<T | null> {
    const [r] = await this.run_([{ sql: this.sql, params: this.params }]);
    const row = r.results[0];
    if (!row) return null;
    return (col ? (row[col] ?? null) : row) as T;
  }
  async all<T = Record<string, unknown>>() {
    const [r] = await this.run_([{ sql: this.sql, params: this.params }]);
    return { success: true, results: r.results as T[], meta: r.meta };
  }
  run() { return this.all(); }
  async raw<T = unknown[]>(): Promise<T[]> {
    const [r] = await this.run_([{ sql: this.sql, params: this.params }]);
    return r.results.map((x) => Object.values(x)) as T[];
  }
}

/**
 * Durable Object errors: one marked `retryable` (and not `overloaded`) is
 * transient and a READ may be retried once on a fresh stub; an `overloaded`
 * object must not be hammered; writes are never retried here (callers that
 * write are idempotent and retry through the queue instead).
 * Source: https://developers.cloudflare.com/durable-objects/best-practices/error-handling/ (checked 2026-12-11)
 */
export function retryableRead(list: Q[], e: unknown): boolean {
  const x = e as { retryable?: boolean; overloaded?: boolean } | null;
  return !!x && x.retryable === true && x.overloaded !== true && list.every((q) => isReadSql(q.sql));
}
export const isOverloaded = (e: unknown) => (e as { overloaded?: boolean } | null)?.overloaded === true
  || /overloaded/i.test(String((e as Error)?.message ?? ''));

export class StoreDb {
  readonly kind = 'store';
  private run_: Runner;
  constructor(stub: SiteStoreRpc, fresh?: () => SiteStoreRpc, readonly name = '') {
    this.run_ = async (list) => {
      try {
        return await stub.query(list);
      } catch (e) {
        if (!fresh || !retryableRead(list, e)) throw e;
        await new Promise((r) => setTimeout(r, 50 + Math.floor(Math.random() * 100)));
        stub = fresh();
        return stub.query(list);
      }
    };
  }
  prepare(sql: string) { return new StoreStatement(this.run_, sql); }
  async batch(stmts: { sql: string; params: unknown[] }[]) {
    if (stmts.length === 0) return [];
    const out = await this.run_(stmts.map((s) => ({ sql: s.sql, params: s.params })));
    return out.map((r) => ({ success: true, results: r.results, meta: r.meta }));
  }
  /** raw multi-statement call, one transaction */
  query(list: Q[]) { return this.run_(list); }
}

// ---------------------------------------------------------------------------
// RoutedDb: per-site tables → the site's store, everything else → D1
// ---------------------------------------------------------------------------

class RoutedStatement {
  constructor(readonly db: RoutedDb, readonly sql: string, readonly params: unknown[] = []) {}
  bind(...params: unknown[]) { return new RoutedStatement(this.db, this.sql, params.map(bindable)); }
  private on() {
    const target = routeOf(this.sql) === 'store' ? this.db.store : this.db.d1;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return (target as any).prepare(this.sql).bind(...this.params);
  }
  first<T = Record<string, unknown>>(col?: string): Promise<T | null> { return this.on().first(col); }
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }> { return this.on().all(); }
  run() { return this.on().run(); }
  raw<T = unknown[]>(): Promise<T[]> { return this.on().raw(); }
}

export class RoutedDb {
  readonly kind = 'routed';
  constructor(readonly d1: D1Database, readonly store: StoreDb) {}
  prepare(sql: string) { return new RoutedStatement(this, sql); }
  /** Statements for one place run as one atomic batch there. A batch that
   *  spans both places runs as two (D1's part first) — not atomic across them. */
  async batch(stmts: RoutedStatement[]) {
    const res: unknown[] = new Array(stmts.length);
    const d1Idx: number[] = [];
    const stIdx: number[] = [];
    stmts.forEach((s, i) => (routeOf(s.sql) === 'store' ? stIdx : d1Idx).push(i));
    if (d1Idx.length) {
      const r = await this.d1.batch(d1Idx.map((i) => this.d1.prepare(stmts[i].sql).bind(...stmts[i].params)));
      d1Idx.forEach((i, k) => { res[i] = r[k]; });
    }
    if (stIdx.length) {
      const r = await this.store.batch(stIdx.map((i) => ({ sql: stmts[i].sql, params: stmts[i].params })));
      stIdx.forEach((i, k) => { res[i] = r[k]; });
    }
    return res;
  }
}

// ---------------------------------------------------------------------------
// mode lookup (cached per isolate)
// ---------------------------------------------------------------------------

const modeCache = new Map<string, { mode: StoreMode; at: number }>();

const asMode = (v: unknown): StoreMode => (STORE_MODES.includes(v as StoreMode) ? (v as StoreMode) : 'd1');

/** Modes of several sites, one D1 query for the ones not cached. A site with
 *  no row (or a deployment that has not applied migration 0022) is 'd1'. */
export async function siteStoreModes(env: StoreEnv, ids: string[], now = Date.now()): Promise<Map<string, StoreMode>> {
  const out = new Map<string, StoreMode>();
  if (!env.SITE_STORE) { for (const id of ids) out.set(id, 'd1'); return out; }
  const missing: string[] = [];
  for (const id of new Set(ids)) {
    const c = modeCache.get(id);
    if (c && now - c.at < MODE_TTL_MS) out.set(id, c.mode);
    else missing.push(id);
  }
  for (let i = 0; i < missing.length; i += 90) {
    const chunk = missing.slice(i, i + 90);
    let rows: { site_id: string; store: string | null }[] = [];
    try {
      rows = (await env.DB.prepare(`SELECT site_id, store FROM sites WHERE site_id IN (${chunk.map(() => '?').join(',')})`)
        .bind(...chunk).all<{ site_id: string; store: string | null }>()).results;
    } catch (e) {
      if (!/no such column/i.test(String((e as Error)?.message))) throw e; // pre-0022 schema → all d1
    }
    const seen = new Map(rows.map((r) => [r.site_id, asMode(r.store)]));
    for (const id of chunk) {
      const m = seen.get(id) ?? 'd1';
      modeCache.set(id, { mode: m, at: now });
      out.set(id, m);
    }
  }
  if (modeCache.size > 5000) modeCache.clear();
  return out;
}

export async function siteStoreMode(env: StoreEnv, siteId: string): Promise<StoreMode> {
  return (await siteStoreModes(env, [siteId])).get(siteId) ?? 'd1';
}

/** Forget a cached mode (the console calls this right after changing one). */
export function forgetStoreMode(siteId: string): void { modeCache.delete(siteId); }

// ---------------------------------------------------------------------------
// handles
// ---------------------------------------------------------------------------

export function storeStub(env: StoreEnv, siteId: string): SiteStoreRpc {
  const ns = env.SITE_STORE;
  if (!ns) throw new Error('SITE_STORE binding missing');
  return ns.get(ns.idFromName(siteId)) as unknown as SiteStoreRpc;
}

/** The site's store, every statement there (cron jobs that run INSIDE a store). */
export function storeDb(env: StoreEnv, siteId: string): StoreDb {
  const make = () => storeStub(env, siteId);
  return new StoreDb(make(), make, siteId);
}

/** A database handle for one site's queries: D1 itself, or a RoutedDb. Typed
 *  as D1Database so existing query functions take it unchanged. */
export function routedDb(env: StoreEnv, siteId: string): D1Database {
  return new RoutedDb(env.DB, storeDb(env, siteId)) as unknown as D1Database;
}

export async function siteDb(env: StoreEnv, siteId: string): Promise<D1Database> {
  const mode = await siteStoreMode(env, siteId);
  return primaryOf(mode) === 'do' ? routedDb(env, siteId) : env.DB;
}
