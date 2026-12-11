/**
 * Moving one site between D1 and its own store (shared/store.ts), driven by
 * the cron mover every few minutes. Resumable and idempotent: every step works
 * in bounded chunks, keeps its cursor in site_store_moves.state, and can be cut
 * off at any point and picked up by the next run.
 *
 * Phases:
 *   wait    sites.store was just set to a dual mode (d1>do / do>d1). Isolates
 *           cache the mode for MODE_TTL_MS, so for that long some consumers may
 *           still write only the old store. `since` is past that window: from
 *           then on every new event is written to BOTH stores.
 *   copy    copy the site's history from the old store to the new one:
 *             events         INSERT OR IGNORE by eid (rows are immutable)
 *             sessions       INSERT OR IGNORE (the final pass fixes the few that
 *                            were still open at `since`)
 *             identities     merge (first_seen MIN, last_seen MAX)
 *             visitor_profiles merge (counters MAX, batch-owned stats copied)
 *             rollups        REPLACE
 *   settle  wait until every session that started before `since` has closed
 *           (a session spans at most SESSION_MAX_SPAN_MS, then idles out).
 *   final   re-copy what may have changed since it was first copied — events
 *           and sessions the cron jobs re-verdicted, sessions that were open at
 *           `since`, recent profiles and rollups — then count events per month
 *           on both sides. Missing rows send it back to copy (at most 3 times).
 *           Then sites.store flips to the new store.
 *   cleanup after KEEP_MS (so a flip that looks wrong can still be moved back
 *           with nothing lost), delete the site's raw data from the old store.
 *           D1 always keeps its rollup rows: the cross-site views read them.
 *
 * Exactness: events are exact (eid). Sessions are exact (closed sessions are
 * copied whole, open ones were written to both since they started). Profile
 * event counters can be off by the events of a visitor that arrive in the
 * milliseconds between reading a chunk and writing it — the same bounded
 * residual the consumer documented before.
 */

import { eventsTableDDL, ensureEventColumns, monthSuffix } from './events';
import { SESSION_IDLE_MS, SESSION_MAX_SPAN_MS } from './ids';
import { forgetStoreMode, siteStoreMode, storeDb, storeStub, MODE_TTL_MS, type Q, type StoreEnv, type StoreMode } from './store';
import { ROLLUP_TABLES } from './store-schema';

export const KEEP_MS = 24 * 3600_000;
const CHUNK = 400;
const DAY = 86_400_000;

export type MovePhase = 'wait' | 'copy' | 'settle' | 'final' | 'cleanup' | 'done' | 'failed';

export interface MoveRow {
  site_id: string;
  target: 'do' | 'd1';
  phase: MovePhase;
  since: number;
  state: string | null;
  lease_until: number;
  started_at: number;
  updated_at: number;
  finished_at: number | null;
  error: string | null;
}

interface MoveState {
  copy_started?: number;
  pass?: 'copy' | 'final';
  steps?: string[];
  step?: number;
  cur?: unknown[];
  floor?: number;
  rows?: Record<string, number>;
  retries?: number;
  verify?: Record<string, [number, number]>;
  cleanup_side?: 'd1' | 'do';
  cleanup_after?: number;
  cleanup_step?: number;
  cancelled?: boolean;
  fail?: string;
}

// ---------------------------------------------------------------------------
// the two sides
// ---------------------------------------------------------------------------

interface Side {
  kind: 'd1' | 'do';
  all(sql: string, params?: unknown[]): Promise<Record<string, unknown>[]>;
  run(list: Q[]): Promise<void>;
}

function d1Side(env: StoreEnv): Side {
  return {
    kind: 'd1',
    all: async (sql, params = []) => (await env.DB.prepare(sql).bind(...params).all<Record<string, unknown>>()).results,
    run: async (list) => {
      if (list.length) await env.DB.batch(list.map((q) => env.DB.prepare(q.sql).bind(...q.params)));
    },
  };
}

function doSide(env: StoreEnv, siteId: string): Side {
  const db = storeDb(env, siteId);
  return {
    kind: 'do',
    all: async (sql, params = []) => (await db.query([{ sql, params }]))[0].results,
    run: async (list) => { if (list.length) await db.query(list); },
  };
}

const sideOf = (env: StoreEnv, siteId: string, kind: 'd1' | 'do') => (kind === 'd1' ? d1Side(env) : doSide(env, siteId));

async function partitions(side: Side): Promise<string[]> {
  const rows = await side.all("SELECT name FROM sqlite_master WHERE type='table' AND name GLOB 'events_[0-9][0-9][0-9][0-9][0-9][0-9]' ORDER BY name");
  return rows.map((r) => String(r.name));
}

async function columns(side: Side, table: string): Promise<string[]> {
  return (await side.all(`PRAGMA table_info(${table})`)).map((r) => String(r.name));
}

// ---------------------------------------------------------------------------
// starting / cancelling (console)
// ---------------------------------------------------------------------------

export class MoveError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

export async function readMove(env: StoreEnv, siteId: string): Promise<MoveRow | null> {
  return env.DB.prepare('SELECT * FROM site_store_moves WHERE site_id = ?').bind(siteId).first<MoveRow>();
}

/** Start moving a site to `target`. Only from a settled mode, one move at a time. */
export async function startMove(env: StoreEnv, siteId: string, target: 'do' | 'd1', now = Date.now()): Promise<MoveRow> {
  if (!env.SITE_STORE) throw new MoveError('not_configured', 'This deployment has no SITE_STORE binding — update the worker configs (DEPLOY.md, "Per-site stores").');
  const mode = await siteStoreMode(env, siteId);
  forgetStoreMode(siteId);
  const fresh = (await env.DB.prepare('SELECT store FROM sites WHERE site_id = ?').bind(siteId).first<{ store: StoreMode }>())?.store ?? mode;
  if (target === 'do' && fresh !== 'd1') throw new MoveError('bad_state', `The site is in mode "${fresh}"; a move to its own store starts from "d1".`);
  if (target === 'd1' && fresh !== 'do') throw new MoveError('bad_state', `The site is in mode "${fresh}"; a move back to D1 starts from "do".`);
  const active = await readMove(env, siteId);
  if (active && active.phase !== 'done' && active.phase !== 'failed') throw new MoveError('busy', 'A move for this site is already in progress.');
  const dual: StoreMode = target === 'do' ? 'd1>do' : 'do>d1';
  // writes to both stores are certain only once every isolate's cached mode has expired
  const since = now + 2 * MODE_TTL_MS + 30_000;
  await env.DB.batch([
    env.DB.prepare('UPDATE sites SET store = ? WHERE site_id = ?').bind(dual, siteId),
    env.DB.prepare(`INSERT OR REPLACE INTO site_store_moves (site_id, target, phase, since, state, lease_until, started_at, updated_at, finished_at, error)
      VALUES (?, ?, 'wait', ?, '{}', 0, ?, ?, NULL, NULL)`).bind(siteId, target, since, now, now),
  ]);
  forgetStoreMode(siteId);
  return (await readMove(env, siteId))!;
}

/** Cancel a move that has not flipped yet: the site goes back to where it was
 *  and the partial copy is deleted from the target. */
export async function cancelMove(env: StoreEnv, siteId: string, now = Date.now()): Promise<MoveRow> {
  const m = await readMove(env, siteId);
  if (!m || !['wait', 'copy', 'settle', 'final'].includes(m.phase)) throw new MoveError('bad_state', 'There is no move to cancel (a finished move is undone by moving back).');
  const back: StoreMode = m.target === 'do' ? 'd1' : 'do';
  const st: MoveState = { ...parse(m.state), cancelled: true, cleanup_side: m.target, cleanup_after: now + 2 * MODE_TTL_MS + 30_000, cleanup_step: 0 };
  await env.DB.batch([
    env.DB.prepare('UPDATE sites SET store = ? WHERE site_id = ?').bind(back, siteId),
    env.DB.prepare(`UPDATE site_store_moves SET phase = 'cleanup', state = ?, updated_at = ? WHERE site_id = ?`).bind(JSON.stringify(st), now, siteId),
  ]);
  forgetStoreMode(siteId);
  return (await readMove(env, siteId))!;
}

const parse = (s: string | null): MoveState => { try { return s ? JSON.parse(s) as MoveState : {}; } catch { return {}; } };

// ---------------------------------------------------------------------------
// the mover (cron)
// ---------------------------------------------------------------------------

/** Advance every unfinished move, within `budgetMs` in total. */
export async function runMoves(env: StoreEnv, budgetMs = 240_000, now = () => Date.now()): Promise<void> {
  let moves: MoveRow[];
  try {
    moves = (await env.DB.prepare(`SELECT * FROM site_store_moves WHERE phase NOT IN ('done', 'failed') ORDER BY started_at`).all<MoveRow>()).results;
  } catch (e) {
    if (/no such table/i.test(String((e as Error)?.message))) return; // migration 0022 not applied yet
    throw e;
  }
  const deadline = now() + budgetMs;
  for (const m of moves) {
    if (now() >= deadline) break;
    try {
      await stepMove(env, m, deadline, now);
    } catch (e) {
      console.error(`store move ${m.site_id} (${m.phase}) failed`, e);
      await env.DB.prepare('UPDATE site_store_moves SET error = ?, lease_until = 0, updated_at = ? WHERE site_id = ?')
        .bind(String((e as Error)?.message ?? e).slice(0, 500), now(), m.site_id).run();
    }
  }
}

async function save(env: StoreEnv, m: MoveRow, phase: MovePhase, st: MoveState, t: number, extra: { finished?: boolean; error?: string | null } = {}) {
  await env.DB.prepare(`UPDATE site_store_moves SET phase = ?, state = ?, updated_at = ?, lease_until = 0,
      finished_at = CASE WHEN ? THEN ? ELSE finished_at END, error = ? WHERE site_id = ?`)
    .bind(phase, JSON.stringify(st), t, extra.finished ? 1 : 0, t, extra.error ?? null, m.site_id).run();
  m.phase = phase;
  m.state = JSON.stringify(st);
}

export async function stepMove(env: StoreEnv, m: MoveRow, deadline: number, now = () => Date.now()): Promise<void> {
  // lease: two overlapping cron runs must not both copy the same chunk
  const t0 = now();
  const got = await env.DB.prepare('UPDATE site_store_moves SET lease_until = ? WHERE site_id = ? AND lease_until < ?')
    .bind(deadline + 60_000, m.site_id, t0).run();
  if (!got.meta.changes) return;

  const st = parse(m.state);
  const source: 'd1' | 'do' = m.target === 'do' ? 'd1' : 'do';

  for (;;) {
    const t = now();
    if (t >= deadline) return save(env, m, m.phase, st, t);
    switch (m.phase) {
      case 'wait': {
        if (t < m.since) return save(env, m, 'wait', st, t);
        st.copy_started = t;
        await beginPass(env, m, st, source, 'copy', 0);
        m.phase = 'copy';
        break;
      }
      case 'copy':
      case 'final': {
        const done = await copyPass(env, m, st, source, deadline, now);
        if (!done) return save(env, m, m.phase, st, now());
        if (m.phase === 'copy') {
          m.phase = 'settle';
          break;
        }
        // final pass done → verify, then flip
        const verdict = await verify(env, m, st, source);
        if (!verdict.ok) {
          st.retries = (st.retries ?? 0) + 1;
          if (st.retries > 3) {
            // give up: back to where the site was, and remove the partial copy
            await env.DB.prepare('UPDATE sites SET store = ? WHERE site_id = ?').bind(source, m.site_id).run();
            forgetStoreMode(m.site_id);
            Object.assign(st, { cancelled: true, fail: `verification failed: ${verdict.detail}`, cleanup_side: m.target, cleanup_after: now() + 2 * MODE_TTL_MS + 30_000, cleanup_step: 0 });
            return save(env, m, 'cleanup', st, now(), { error: st.fail });
          }
          await beginPass(env, m, st, source, 'copy', 0);
          m.phase = 'copy';
          break;
        }
        if (m.target === 'do') await copyBatchWatermarks(env, m.site_id);
        await env.DB.prepare('UPDATE sites SET store = ? WHERE site_id = ?').bind(m.target, m.site_id).run();
        forgetStoreMode(m.site_id);
        st.cleanup_side = source;
        st.cleanup_after = now() + KEEP_MS;
        st.cleanup_step = 0;
        m.phase = 'cleanup';
        break;
      }
      case 'settle': {
        const ready = m.since + SESSION_MAX_SPAN_MS + SESSION_IDLE_MS + 10 * 60_000;
        if (t < ready) return save(env, m, 'settle', st, t);
        const floor = Math.min(m.since, st.copy_started ?? m.since) - 3 * DAY;
        await beginPass(env, m, st, source, 'final', floor);
        m.phase = 'final';
        break;
      }
      case 'cleanup': {
        if (t < (st.cleanup_after ?? 0)) return save(env, m, 'cleanup', st, t);
        const done = await cleanup(env, m.site_id, st, deadline, now);
        if (!done) return save(env, m, 'cleanup', st, now());
        return save(env, m, st.cancelled ? 'failed' : 'done', st, now(), { finished: true, error: st.cancelled ? (st.fail || 'cancelled') : null });
      }
      default:
        return save(env, m, m.phase, st, t);
    }
  }
}

// ---------------------------------------------------------------------------
// copy passes
// ---------------------------------------------------------------------------

async function beginPass(env: StoreEnv, m: MoveRow, st: MoveState, source: 'd1' | 'do', pass: 'copy' | 'final', floor: number) {
  const src = sideOf(env, m.site_id, source);
  const months = (await partitions(src)).filter((t) => !floor || t.slice(7) >= monthSuffix(floor));
  st.pass = pass;
  st.floor = floor;
  st.steps = [...months, 'sessions', 'identities', 'visitor_profiles', 'rollups'];
  st.step = 0;
  st.cur = undefined;
}

/** Copy chunks until the pass is complete (true) or the deadline (false). */
async function copyPass(env: StoreEnv, m: MoveRow, st: MoveState, source: 'd1' | 'do', deadline: number, now: () => number): Promise<boolean> {
  const src = sideOf(env, m.site_id, source);
  const dst = sideOf(env, m.site_id, m.target);
  const final = st.pass === 'final';
  const floor = st.floor ?? 0;
  const ensured = new Set<string>();
  const colCache = new Map<string, string[]>();
  const shared = async (table: string) => {
    const k = table;
    if (!colCache.has(k)) {
      const [a, b] = await Promise.all([columns(src, table), columns(dst, table)]);
      const bs = new Set(b);
      colCache.set(k, a.filter((c) => bs.has(c) && c !== 'id'));
    }
    return colCache.get(k)!;
  };
  st.rows ??= {};

  while ((st.step ?? 0) < (st.steps?.length ?? 0)) {
    if (now() >= deadline) return false;
    const step = st.steps![st.step!];
    let n = 0;

    if (step.startsWith('events_')) {
      if (dst.kind === 'd1' && !ensured.has(step)) {
        const sfx = step.slice(7);
        await env.DB.batch(eventsTableDDL(sfx).map((s) => env.DB.prepare(s)));
        await ensureEventColumns(env.DB, sfx);
        ensured.add(step);
      } else if (dst.kind === 'do' && !ensured.has(step)) {
        // a no-op write: the store creates (or repairs) a missing month table on it
        await dst.run([{ sql: `DELETE FROM ${step} WHERE 0`, params: [] }]);
        colCache.delete(step);
        ensured.add(step);
      }
      const [ts, id] = (st.cur as [number, number] | undefined) ?? [final ? floor : -1, -1];
      const cols = await shared(step);
      const rows = await src.all(
        `SELECT id AS _id, ${cols.join(', ')} FROM ${step} WHERE site_id = ? AND (ts > ? OR (ts = ? AND id > ?)) ORDER BY ts, id LIMIT ${CHUNK}`,
        [m.site_id, ts, ts, id]);
      if (rows.length) {
        await writeRows(dst, step, cols, rows, final ? 'replace' : 'ignore');
        const last = rows[rows.length - 1];
        st.cur = [Number(last.ts), Number(last._id)];
      }
      n = rows.length;
    } else if (step === 'sessions') {
      const [sa, rid] = (st.cur as [number, number] | undefined) ?? [final ? floor - DAY : -1, -1];
      const cols = await shared('sessions');
      const closed = final ? ` AND last_active_at < ${Math.floor(now() - SESSION_IDLE_MS)}` : '';
      const rows = await src.all(
        `SELECT rowid AS _rid, ${cols.join(', ')} FROM sessions WHERE site_id = ? AND (started_at > ? OR (started_at = ? AND rowid > ?))${closed} ORDER BY started_at, rowid LIMIT ${CHUNK}`,
        [m.site_id, sa, sa, rid]);
      if (rows.length) {
        await writeRows(dst, 'sessions', cols, rows, final ? 'replace' : 'ignore');
        const last = rows[rows.length - 1];
        st.cur = [Number(last.started_at), Number(last._rid)];
      }
      n = rows.length;
    } else if (step === 'identities') {
      const [u, v] = (st.cur as [string, string] | undefined) ?? ['', ''];
      const cols = await shared('identities');
      const rows = await src.all(
        `SELECT ${cols.join(', ')} FROM identities WHERE site_id = ? AND (user_id > ? OR (user_id = ? AND visitor_id > ?))${final ? ' AND last_seen >= ?' : ''} ORDER BY user_id, visitor_id LIMIT ${CHUNK}`,
        final ? [m.site_id, u, u, v, floor] : [m.site_id, u, u, v]);
      if (rows.length) {
        await dst.run(rows.map((r) => identityMerge(cols, r)));
        const last = rows[rows.length - 1];
        st.cur = [String(last.user_id), String(last.visitor_id)];
      }
      n = rows.length;
    } else if (step === 'visitor_profiles') {
      const [v] = (st.cur as [string] | undefined) ?? [''];
      const cols = await shared('visitor_profiles');
      const rows = await src.all(
        `SELECT ${cols.join(', ')} FROM visitor_profiles WHERE site_id = ? AND visitor_id > ?${final ? ' AND last_seen >= ?' : ''} ORDER BY visitor_id LIMIT ${CHUNK}`,
        final ? [m.site_id, v, floor] : [m.site_id, v]);
      if (rows.length) {
        await dst.run(rows.map((r) => profileMerge(cols, r)));
        st.cur = [String(rows[rows.length - 1].visitor_id)];
      }
      n = rows.length;
    } else if (step === 'rollups') {
      const [d] = (st.cur as [string] | undefined) ?? [final ? new Date(floor - DAY).toISOString().slice(0, 10) : ''];
      const days = (await src.all(`SELECT DISTINCT day FROM rollup_site_daily WHERE site_id = ? AND day > ? ORDER BY day LIMIT 20`, [m.site_id, d]))
        .map((r) => String(r.day));
      for (const day of days) await copyRollupDay(src, dst, m.site_id, day, shared);
      if (days.length) st.cur = [days[days.length - 1]];
      n = days.length ? CHUNK : 0; // a full page of days → maybe more
      if (days.length < 20) n = 0;
    }

    st.rows[step] = (st.rows[step] ?? 0) + (step === 'rollups' ? 0 : n);
    if (n < CHUNK) { st.step = (st.step ?? 0) + 1; st.cur = undefined; }
  }
  return true;
}

async function copyRollupDay(src: Side, dst: Side, siteId: string, day: string, shared: (t: string) => Promise<string[]>) {
  for (const t of ROLLUP_TABLES) {
    const cols = await shared(t);
    const rows = await src.all(`SELECT ${cols.join(', ')} FROM ${t} WHERE site_id = ? AND day = ?`, [siteId, day]);
    // the day's rows are rewritten as a whole: a path that vanished upstream must vanish here too
    const list: Q[] = [{ sql: `DELETE FROM ${t} WHERE site_id = ? AND day = ?`, params: [siteId, day] }];
    for (const r of rows) list.push(insertRow(t, cols, r, 'replace'));
    for (let i = 0; i < list.length; i += CHUNK) await dst.run(list.slice(i, i + CHUNK));
  }
}

function insertRow(table: string, cols: string[], r: Record<string, unknown>, how: 'ignore' | 'replace'): Q {
  return {
    sql: `INSERT OR ${how === 'ignore' ? 'IGNORE' : 'REPLACE'} INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`,
    params: cols.map((c) => r[c] ?? null),
  };
}

async function writeRows(dst: Side, table: string, cols: string[], rows: Record<string, unknown>[], how: 'ignore' | 'replace') {
  await dst.run(rows.map((r) => insertRow(table, cols, r, how)));
}

function profileMerge(cols: string[], r: Record<string, unknown>): Q {
  const set: Record<string, string> = {
    events_count: 'MAX(visitor_profiles.events_count, excluded.events_count)',
    // owned by the daily batch, which runs only on the old store while moving
    sessions_count: 'excluded.sessions_count',
    interval_mean: 'excluded.interval_mean',
    interval_m2: 'excluded.interval_m2',
    interval_cv: 'excluded.interval_cv',
    interval_n: 'excluded.interval_n',
    active_hours: 'excluded.active_hours',
    fp_hash: 'COALESCE(visitor_profiles.fp_hash, excluded.fp_hash)',
    ip24_hash: 'COALESCE(visitor_profiles.ip24_hash, excluded.ip24_hash)',
    asn: 'COALESCE(visitor_profiles.asn, excluded.asn)',
    bot_score: 'MAX(visitor_profiles.bot_score, excluded.bot_score)',
    verdict: 'CASE WHEN excluded.bot_score >= visitor_profiles.bot_score THEN excluded.verdict ELSE visitor_profiles.verdict END',
    first_seen: 'MIN(COALESCE(visitor_profiles.first_seen, excluded.first_seen), COALESCE(excluded.first_seen, visitor_profiles.first_seen))',
    last_seen: 'MAX(COALESCE(visitor_profiles.last_seen, 0), COALESCE(excluded.last_seen, 0))',
  };
  const upd = cols.filter((c) => set[c]).map((c) => `${c} = ${set[c]}`);
  return {
    sql: `INSERT INTO visitor_profiles (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})
      ON CONFLICT(site_id, visitor_id) DO UPDATE SET ${upd.join(', ')}`,
    params: cols.map((c) => r[c] ?? null),
  };
}

function identityMerge(cols: string[], r: Record<string, unknown>): Q {
  return {
    sql: `INSERT INTO identities (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})
      ON CONFLICT(site_id, user_id, visitor_id) DO UPDATE SET
        traits = COALESCE(excluded.traits, identities.traits),
        first_seen = MIN(COALESCE(identities.first_seen, excluded.first_seen), COALESCE(excluded.first_seen, identities.first_seen)),
        last_seen = MAX(COALESCE(identities.last_seen, 0), COALESCE(excluded.last_seen, 0))`,
    params: cols.map((c) => r[c] ?? null),
  };
}

/** Every month's event count for the site must be at least as high on the new
 *  side (it can be higher: an event mirrored there in the copy window). */
async function verify(env: StoreEnv, m: MoveRow, st: MoveState, source: 'd1' | 'do'): Promise<{ ok: boolean; detail: string }> {
  const src = sideOf(env, m.site_id, source);
  const dst = sideOf(env, m.site_id, m.target);
  const dstTables = new Set(await partitions(dst));
  const out: Record<string, [number, number]> = {};
  const bad: string[] = [];
  for (const t of await partitions(src)) {
    const a = Number((await src.all(`SELECT COUNT(*) AS n FROM ${t} WHERE site_id = ?`, [m.site_id]))[0]?.n ?? 0);
    if (a === 0) continue;
    const b = dstTables.has(t) ? Number((await dst.all(`SELECT COUNT(*) AS n FROM ${t} WHERE site_id = ?`, [m.site_id]))[0]?.n ?? 0) : 0;
    out[t] = [a, b];
    if (b < a) bad.push(`${t} ${b}/${a}`);
  }
  st.verify = out;
  return { ok: bad.length === 0, detail: bad.join(', ') };
}

/** The daily batch keeps per-store watermarks; a site entering its own store
 *  starts from the deployment's, so the window already analysed in D1 is not
 *  folded into its profiles a second time. */
async function copyBatchWatermarks(env: StoreEnv, siteId: string) {
  for (const k of ['batch_wm_profiles_ts', 'batch_wm_clusters_ts']) {
    await env.DB.prepare(`INSERT INTO instance_settings (key, value, updated_at)
      SELECT ?, value, ? FROM instance_settings WHERE key = ?
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
      .bind(`${k}:${siteId}`, Date.now(), k).run();
  }
}

// ---------------------------------------------------------------------------
// cleanup: delete the site's raw data from the side it left
// ---------------------------------------------------------------------------

async function cleanup(env: StoreEnv, siteId: string, st: MoveState, deadline: number, now: () => number): Promise<boolean> {
  if (st.cleanup_side === 'do') {
    await storeStub(env, siteId).wipe();
    return true;
  }
  const db = env.DB;
  const tables = [...await partitions(d1Side(env)), 'sessions', 'identities', 'visitor_profiles'];
  // a cancelled move to D1 also leaves rollup rows it copied in — but D1's
  // rollups are the cross-site copies of the store's, so they stay either way
  while ((st.cleanup_step ?? 0) < tables.length) {
    if (now() >= deadline) return false;
    const t = tables[st.cleanup_step!];
    const r = await db.prepare(`DELETE FROM ${t} WHERE rowid IN (SELECT rowid FROM ${t} WHERE site_id = ? LIMIT 2000)`).bind(siteId).run();
    if ((r.meta.changes ?? 0) < 2000) st.cleanup_step = (st.cleanup_step ?? 0) + 1;
  }
  return true;
}

// ---------------------------------------------------------------------------
// rollups: the store computes them; D1 keeps a copy for cross-site views
// ---------------------------------------------------------------------------

/** Copy a store-resident site's rollup rows for some days into D1. */
export async function syncRollupsToD1(env: StoreEnv, siteId: string, days: string[]): Promise<void> {
  const src = doSide(env, siteId);
  const dst = d1Side(env);
  const cache = new Map<string, string[]>();
  const shared = async (t: string) => {
    if (!cache.has(t)) {
      const [a, b] = await Promise.all([columns(src, t), columns(dst, t)]);
      const bs = new Set(b);
      cache.set(t, a.filter((c) => bs.has(c)));
    }
    return cache.get(t)!;
  };
  for (const day of days) await copyRollupDay(src, dst, siteId, day, shared);
}
