/**
 * Which store each site's analytics live in, for the cron jobs
 * (shared/store.ts, docs/SCALING.md).
 *
 * Every job runs once over D1 — for the sites whose primary store is D1 — and
 * once inside each site's own store for the sites that have been moved. A site
 * in the middle of a move (d1>do / do>d1) is handled where its reads go: the
 * other side only receives the mirrored events until the move completes.
 */

import { primaryOf, storeDb, type StoreEnv, type StoreMode } from '../../../shared/store';

export interface SiteRow { site_id: string; timezone: string; store: StoreMode }

export async function activeSites(env: StoreEnv): Promise<SiteRow[]> {
  try {
    return (await env.DB.prepare(
      "SELECT site_id, COALESCE(timezone, 'UTC') AS timezone, COALESCE(store, 'd1') AS store FROM sites WHERE status = 'active'",
    ).all<SiteRow>()).results;
  } catch (e) {
    if (!/no such column/i.test(String((e as Error)?.message))) throw e;
    // migration 0022 not applied yet: everything is in D1
    const rows = await env.DB.prepare("SELECT site_id, COALESCE(timezone, 'UTC') AS timezone FROM sites WHERE status = 'active'")
      .all<{ site_id: string; timezone: string }>();
    return rows.results.map((r) => ({ ...r, store: 'd1' as StoreMode }));
  }
}

/** Sites whose primary store is D1, and sites whose primary is their own store. */
export async function sitesByStore(env: StoreEnv): Promise<{ d1: SiteRow[]; own: SiteRow[] }> {
  const all = await activeSites(env);
  const own = env.SITE_STORE ? all.filter((s) => primaryOf(s.store) === 'do') : [];
  const ownIds = new Set(own.map((s) => s.site_id));
  return { d1: all.filter((s) => !ownIds.has(s.site_id)), own };
}

/** The site's own store as a D1-typed handle (every statement runs there). */
export const ownDb = (env: StoreEnv, siteId: string) => storeDb(env, siteId) as unknown as D1Database;
