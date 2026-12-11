/**
 * Consumer helpers (kept out of the entry module: a Workers entry module may
 * export only handlers and classes).
 */

import { monthSuffix, eventsTableDDL, ensureEventColumns, eventsTableName, type EventRow } from '../../../shared/events';
import { aggregateUpserts, dedupeByEid, eventInsert, DEFAULT_ENGAGED_MS } from '../../../shared/ingestwrite';

/** Months whose table+indexes this isolate has already ensured, per database. */
const ensuredMonthsByDb = new WeakMap<object, Set<string>>();

/** Per-site engagement dwell threshold in ms, cached per isolate (immutable after creation). */
const siteEngagedMs = new Map<string, number>();

export async function ensureThresholds(db: D1Database, siteIds: string[]): Promise<void> {
  const missing = [...new Set(siteIds)].filter((id) => !siteEngagedMs.has(id));
  for (let i = 0; i < missing.length; i += 90) {
    const chunk = missing.slice(i, i + 90);
    const rows = await db.prepare(
      `SELECT site_id, engaged_seconds FROM sites WHERE site_id IN (${chunk.map(() => '?').join(',')})`,
    ).bind(...chunk).all<{ site_id: string; engaged_seconds: number }>();
    const seen = new Set<string>();
    for (const r of rows.results) {
      siteEngagedMs.set(r.site_id, (r.engaged_seconds > 0 ? r.engaged_seconds : 15) * 1000);
      seen.add(r.site_id);
    }
    for (const id of chunk) if (!seen.has(id)) siteEngagedMs.set(id, DEFAULT_ENGAGED_MS);
  }
}

export const engaged = (siteId: string) => siteEngagedMs.get(siteId) ?? DEFAULT_ENGAGED_MS;

/** A message is one EventRow (older ingest) or `{ v: 2, rows }` (one request's events). */
export function unpack(body: unknown): EventRow[] {
  const b = body as { v?: number; rows?: unknown[] } | null;
  const list = b && b.v === 2 && Array.isArray(b.rows) ? b.rows : [body];
  return list.filter(isPlausibleRow);
}

function isPlausibleRow(row: unknown): row is EventRow {
  const r = row as EventRow;
  return !!r && typeof r.site_id === 'string' && typeof r.event === 'string'
    && typeof r.visitor_id === 'string' && typeof r.session_id === 'string'
    && typeof r.ts === 'number';
}

/** Backoff for a retried message: grows with attempts; longer when overloaded. */
export function retryDelay(attempts: number, overloaded: boolean): number {
  const base = overloaded ? 30 : 5;
  return Math.min(overloaded ? 600 : 300, base * 2 ** Math.max(0, attempts - 1));
}

// ---------------------------------------------------------------------------
// D1
// ---------------------------------------------------------------------------

/** Write events to D1 exactly once. Returns rows written (D1's own count). */
export async function writeD1(db: D1Database, input: EventRow[]): Promise<{ fresh: number; rowsWritten: number }> {
  const rows = dedupeByEid(input);
  if (rows.length === 0) return { fresh: 0, rowsWritten: 0 };
  const months = [...new Set(rows.map((r) => monthSuffix(r.ts)))];
  let ensuredMonths = ensuredMonthsByDb.get(db);
  if (!ensuredMonths) ensuredMonthsByDb.set(db, (ensuredMonths = new Set()));
  for (const suffix of months) {
    if (ensuredMonths.has(suffix)) continue;
    await db.batch(eventsTableDDL(suffix).map((sql) => db.prepare(sql)));
    // a month table created before a later migration lacks that migration's
    // columns; repair before writing (once per isolate per month)
    await ensureEventColumns(db, suffix);
    ensuredMonths.add(suffix);
  }

  // which eids are already stored (a redelivered message) — one read per month
  const have = new Set<string>();
  const reads: D1PreparedStatement[] = [];
  for (const suffix of months) {
    const eids = rows.filter((r) => monthSuffix(r.ts) === suffix && r.eid).map((r) => r.eid);
    for (let i = 0; i < eids.length; i += 90) {
      const chunk = eids.slice(i, i + 90);
      reads.push(db.prepare(`SELECT eid FROM ${eventsTableName(suffix)} WHERE eid IN (${chunk.map(() => '?').join(',')})`).bind(...chunk));
    }
  }
  if (reads.length) {
    for (const r of await db.batch<{ eid: string }>(reads)) for (const x of r.results) have.add(x.eid);
  }
  const fresh = rows.filter((r) => !r.eid || !have.has(r.eid));
  if (fresh.length === 0) return { fresh: 0, rowsWritten: 0 };

  // ONE atomic batch: event inserts (OR IGNORE, a second guard) + merged upserts
  const stmts = [...fresh.map(eventInsert), ...aggregateUpserts(fresh, engaged)]
    .map((q) => db.prepare(q.sql).bind(...q.params));
  const res = await db.batch(stmts);
  const rowsWritten = res.reduce((s, r) => s + (Number((r.meta as { rows_written?: number })?.rows_written) || 0), 0);
  return { fresh: fresh.length, rowsWritten };
}

