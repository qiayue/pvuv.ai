/**
 * pvuv.ai consumer worker — INGEST_QUEUE consumer (PROJECT_PLAN.md §18.3).
 *
 * Writes enriched+scored EventRows into the site's store: D1 (monthly
 * events_YYYYMM tables + sessions / identities / visitor_profiles), or the
 * site's own Durable Object once it has been moved there (shared/store.ts,
 * docs/SCALING.md). During a move a site is written to both.
 *
 * Exactly-once: an event row carries a stable `eid` (UNIQUE per partition).
 * Only events whose eid is not in the store yet are inserted AND fed into the
 * session / identity / profile upserts, so a Cloudflare Queues redelivery
 * (at-least-once) changes nothing the second time — the additive counters
 * included. In a site's store the check, the inserts and the upserts are one
 * transaction; in D1 the check is a read just before the atomic batch.
 *
 * Fewer statements: all events of one session in a batch become ONE sessions
 * upsert, all of one visitor ONE profile upsert (shared/ingestwrite.ts) — D1
 * runs one statement at a time for the whole deployment.
 *
 * Failure handling is per message: a message is retried (with backoff) only
 * if a store it had to be written to failed; the rest of the batch is acked.
 * An overloaded store is retried later rather than immediately.
 */

import type { EventRow } from '../../../shared/events';
import { ensureThresholds, engaged, unpack, retryDelay, writeD1 } from './write';
import { siteStoreModes, storeStub, writesD1, writesDo, isOverloaded, type StoreMode } from '../../../shared/store';
import { SiteStore } from '../../../shared/sitestore';

export { SiteStore };

export interface Env {
  DB: D1Database;
  SITE_STORE?: DurableObjectNamespace;
}

// ---------------------------------------------------------------------------
// queue handler
// ---------------------------------------------------------------------------

export default {
  async queue(batch: MessageBatch<unknown>, env: Env): Promise<void> {
    const started = Date.now();
    const items = batch.messages.map((msg) => ({ msg, rows: unpack(msg.body) }));
    const all = items.flatMap((i) => i.rows);
    if (all.length === 0) { batch.ackAll(); return; }

    const siteIds = [...new Set(all.map((r) => r.site_id))];
    let modes: Map<string, StoreMode>;
    try {
      [modes] = await Promise.all([siteStoreModes(env, siteIds), ensureThresholds(env.DB, siteIds)]);
    } catch (err) {
      console.error('consumer: site lookup failed', err);
      for (const { msg } of items) msg.retry({ delaySeconds: retryDelay(msg.attempts, isOverloaded(err)) });
      return;
    }

    const d1Rows: EventRow[] = [];
    const doRows = new Map<string, EventRow[]>();
    for (const r of all) {
      const mode = modes.get(r.site_id) ?? 'd1';
      if (writesD1(mode)) d1Rows.push(r);
      if (writesDo(mode)) (doRows.get(r.site_id) ?? doRows.set(r.site_id, []).get(r.site_id)!).push(r);
    }

    /** site_id → the error that failed one of its stores */
    const failed = new Map<string, unknown>();
    const stats = { d1: { fresh: 0, rows: 0 }, do: { fresh: 0, rows: 0, sites: doRows.size } };

    const tasks: Promise<void>[] = [];
    if (d1Rows.length) {
      tasks.push(writeD1(env.DB, d1Rows).then((r) => { stats.d1.fresh += r.fresh; stats.d1.rows += r.rowsWritten; }, (err) => {
        console.error('consumer: D1 write failed', err);
        for (const r of d1Rows) failed.set(r.site_id, err);
      }));
    }
    for (const [siteId, rows] of doRows) {
      tasks.push(storeStub(env, siteId).ingest(rows, engaged(siteId)).then((r) => { stats.do.fresh += r.fresh; stats.do.rows += r.rows_written; }, (err) => {
        console.error(`consumer: store write failed for ${siteId}`, err);
        failed.set(siteId, err);
      }));
    }
    await Promise.all(tasks);

    let retried = 0;
    for (const { msg, rows } of items) {
      const err = rows.map((r) => failed.get(r.site_id)).find((e) => e !== undefined);
      if (err === undefined) msg.ack();
      else { retried++; msg.retry({ delaySeconds: retryDelay(msg.attempts, isOverloaded(err)) }); }
    }

    // write accounting (log only): what each store cost, so the expensive
    // writes are visible before they become a bill or a backlog
    console.log(`consumer_writes events=${all.length} d1_fresh=${stats.d1.fresh} d1_rows_written=${stats.d1.rows} do_sites=${stats.do.sites} do_fresh=${stats.do.fresh} do_rows_written=${stats.do.rows} retried_msgs=${retried} ms=${Date.now() - started}`);
  },
} satisfies ExportedHandler<Env>;
