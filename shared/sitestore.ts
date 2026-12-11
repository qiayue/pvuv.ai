/**
 * SiteStore — one SQLite-backed Durable Object per site (shared/store.ts).
 * Exported by the consumer worker; the api, console and cron workers bind the
 * same class with `script_name = "pvuv-consumer"`.
 *
 * SQLite-backed objects: https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/
 * Limits (10 GB per object on Workers Paid, ~1,000 requests/s soft limit per
 * object): https://developers.cloudflare.com/durable-objects/platform/limits/ (checked 2026-12-11)
 */

import { DurableObject } from 'cloudflare:workers';
import { StoreCore, type SqlLike } from './storecore';
import type { Q, QResult } from './store';
import type { EventRow } from './events';

export class SiteStore extends DurableObject<Record<string, unknown>> {
  private core: StoreCore;

  constructor(ctx: DurableObjectState, env: Record<string, unknown>) {
    super(ctx, env);
    const sql = ctx.storage.sql;
    const like: SqlLike = {
      exec: (q, ...p) => sql.exec(q, ...(p as SqlStorageValue[])) as unknown as ReturnType<SqlLike['exec']>,
      transactionSync: (fn) => ctx.storage.transactionSync(fn),
    };
    this.core = new StoreCore(like);
    ctx.blockConcurrencyWhile(async () => this.core.migrate());
  }

  async query(list: Q[]): Promise<QResult[]> {
    return this.core.query(list);
  }

  async ingest(rows: EventRow[], engagedMs: number): Promise<{ fresh: number; rows_written: number }> {
    return this.core.ingest(rows, engagedMs);
  }

  async size(): Promise<number> {
    return this.ctx.storage.sql.databaseSize;
  }

  /** Delete everything (after the site moved back to D1 and was verified). */
  async wipe(): Promise<void> {
    await this.ctx.storage.deleteAll();
    this.core = new StoreCore({
      exec: (q, ...p) => this.ctx.storage.sql.exec(q, ...(p as SqlStorageValue[])) as unknown as ReturnType<SqlLike['exec']>,
      transactionSync: (fn) => this.ctx.storage.transactionSync(fn),
    });
    this.core.migrate();
  }
}
