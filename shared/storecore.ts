/**
 * The logic of one site's store, independent of the Durable Object runtime so
 * it can be tested against any synchronous SQLite (test/ uses node:sqlite).
 * shared/sitestore.ts wraps it in the SiteStore Durable Object.
 */

import { STORE_SCHEMA } from './store-schema';
import { eventsTableDDL, eventsTableName, EVENT_LATE_COLUMNS, monthSuffix, type EventRow } from './events';
import { aggregateUpserts, dedupeByEid, eventInsert } from './ingestwrite';
import { isReadSql, type Q, type QResult } from './store';

export interface SqlCursor { toArray(): Record<string, unknown>[]; readonly rowsRead: number; readonly rowsWritten: number }
export interface SqlLike {
  exec(sql: string, ...params: unknown[]): SqlCursor;
  transactionSync<T>(fn: () => T): T;
}

/** Log a statement that read more rows than this (statement head only, never
 *  parameters — they carry visitor ids). Store reads are billed per row. */
const HEAVY_ROWS = 200_000;

const DUP = /duplicate column name|already exists/i;
const STALE = /no such table|no such column|has no column named/i;

function bindValue(v: unknown): unknown {
  if (v === undefined || v === null) return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'bigint') return Number(v);
  if (typeof v === 'number' || typeof v === 'string' || v instanceof ArrayBuffer) return v;
  return String(v);
}

export class StoreCore {
  private months = new Set<string>();

  constructor(private sql: SqlLike) {}

  /** Create the base tables; remember how many schema statements ran so a
   *  later release only runs the new ones. `all` re-runs every statement
   *  (each is idempotent) — the self-heal when a table turns out missing. */
  migrate(all = false): void {
    this.sql.exec(`CREATE TABLE IF NOT EXISTS _store_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
    const row = this.sql.exec(`SELECT value FROM _store_meta WHERE key = 'schema'`).toArray()[0];
    const done = all ? 0 : row ? Number(row.value) : 0;
    for (let i = done; i < STORE_SCHEMA.length; i++) {
      try { this.sql.exec(STORE_SCHEMA[i]); } catch (e) { if (!DUP.test(String((e as Error).message))) throw e; }
    }
    if (all || done !== STORE_SCHEMA.length) {
      this.sql.exec(`INSERT OR REPLACE INTO _store_meta (key, value) VALUES ('schema', ?)`, String(STORE_SCHEMA.length));
    }
    if (all) this.months.clear();
  }

  /** Make sure one month partition exists with every late column. */
  ensureMonth(suffix: string): void {
    if (this.months.has(suffix)) return;
    for (const s of eventsTableDDL(suffix)) this.sql.exec(s);
    const t = eventsTableName(suffix);
    const have = new Set(this.sql.exec(`PRAGMA table_info(${t})`).toArray().map((c) => String(c.name)));
    for (const col of EVENT_LATE_COLUMNS) {
      if (!have.has(col.name)) this.sql.exec(`ALTER TABLE ${t} ADD COLUMN ${col.name} ${col.ddl}`);
    }
    this.months.add(suffix);
  }

  private one(q: Q): QResult {
    const cur = this.sql.exec(q.sql, ...q.params.map(bindValue));
    const results = cur.toArray();
    if (cur.rowsRead >= HEAVY_ROWS) {
      console.log(`site store heavy query rows_read=${cur.rowsRead} sql=${q.sql.replace(/\s+/g, ' ').slice(0, 160)}`);
    }
    const write = !isReadSql(q.sql);
    const changes = write ? Number(this.sql.exec(`SELECT changes() AS c`).toArray()[0]?.c ?? 0) : 0;
    const last = write ? Number(this.sql.exec(`SELECT last_insert_rowid() AS r`).toArray()[0]?.r ?? 0) : 0;
    return { results, meta: { changes, last_row_id: last, rows_read: cur.rowsRead, rows_written: cur.rowsWritten } };
  }

  /** Run statements; more than one run in a single transaction (like D1's
   *  batch). A missing table or column re-runs the schema once and retries. */
  query(list: Q[]): QResult[] {
    const run = () => (list.length > 1 ? this.sql.transactionSync(() => list.map((q) => this.one(q))) : list.map((q) => this.one(q)));
    try {
      return run();
    } catch (e) {
      if (!STALE.test(String((e as Error).message))) throw e;
      this.migrate(true);
      for (const q of list) {
        const m = /\bevents_(\d{6})\b/.exec(q.sql);
        if (m && !isReadSql(q.sql)) this.ensureMonth(m[1]);
      }
      return run();
    }
  }

  /**
   * Write a batch of events exactly once: each event row is inserted only if
   * its eid is new here, and only the new ones feed the sessions / identities /
   * profiles upserts — all in one transaction, so a redelivered queue message
   * changes nothing the second time.
   */
  ingest(rows: EventRow[], engagedMs: number): { fresh: number; rows_written: number } {
    const list = dedupeByEid(rows);
    for (const s of new Set(list.map((r) => monthSuffix(r.ts)))) this.ensureMonth(s);
    let written = 0;
    const fresh = this.sql.transactionSync(() => {
      const out: EventRow[] = [];
      for (const r of list) {
        const q = eventInsert(r);
        const cur = this.sql.exec(q.sql, ...q.params.map(bindValue));
        cur.toArray();
        written += cur.rowsWritten;
        if (Number(this.sql.exec(`SELECT changes() AS c`).toArray()[0]?.c ?? 0) > 0) out.push(r);
      }
      for (const q of aggregateUpserts(out, () => engagedMs)) {
        const cur = this.sql.exec(q.sql, ...q.params.map(bindValue));
        cur.toArray();
        written += cur.rowsWritten;
      }
      return out.length;
    });
    return { fresh, rows_written: written };
  }
}
