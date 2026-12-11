/**
 * Per-site stores (shared/store.ts) — the same data must give the same
 * answers whether a site lives in D1 or in its own Durable Object, and moving
 * it between the two (shared/storemove.ts) must lose nothing.
 */
import { suite, eq, ok, freshD1, FakeD1, FakeNS } from './harness';
import type { EventRow } from '../shared/events';
import { EVENT_COLUMNS } from '../shared/events';
import { STORE_TABLES } from '../shared/store-schema';
import { routeOf, routedDb, forgetStoreMode, siteDb } from '../shared/store';
import { aggregateUpserts } from '../shared/ingestwrite';
import { writeD1 } from '../workers/consumer/src/write';
import consumer from '../workers/consumer/src/index';
import { startMove, runMoves, readMove, cancelMove } from '../shared/storemove';
import * as Q from '../workers/api/src/queries';
import { rollupSiteDay, existingEventTables, runHourlyRollup } from '../workers/cron/src/rollup';
import { runDailyBatch } from '../workers/cron/src/batch';
import { runRetentionPurge } from '../workers/cron/src/retention';
import { runAnomalyDetection } from '../workers/cron/src/anomaly';
import { localDaySpan } from '../shared/tz';

const NOW = Date.UTC(2026, 11, 2, 12, 0, 0); // 2026-12-02 12:00 UTC
const T0 = Date.UTC(2026, 10, 29, 6, 0, 0);  // window spans the Nov→Dec partition boundary

// ---------------------------------------------------------------------------
// synthetic traffic
// ---------------------------------------------------------------------------

function rng(seed: number) { return () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff); }

function makeEvents(siteId: string, seed: number, n = 400): EventRow[] {
  const r = rng(seed);
  const pick = <T>(a: T[]) => a[Math.floor(r() * a.length)];
  const out: EventRow[] = [];
  let ts = T0;
  for (let v = 0; out.length < n; v++) {
    const vid = `v${seed}_${v % 60}`;
    const sid = `s${seed}_${v}`;
    const bot = r() < 0.15;
    const ref = pick([null, 'google.com', 'news.ycombinator.com', 'example.org']);
    const steps = 1 + Math.floor(r() * 5);
    for (let k = 0; k < steps && out.length < n; k++) {
      ts += Math.floor(r() * 20 * 60_000);
      const ev = k === 0 ? 'pageview' : pick(['pageview', 'page_pulse', 'page_pulse', 'page_leave', 'signup', 'outbound_click']);
      const path = pick(['/', '/pricing', '/blog/a', '/blog/b', '/docs']);
      const row: Record<string, unknown> = {};
      for (const c of EVENT_COLUMNS) row[c] = null;
      Object.assign(row, {
        eid: `${siteId}-${out.length}-${seed}`, site_id: siteId, event: ev, visitor_id: vid, session_id: sid,
        user_id: r() < 0.1 ? `u${v % 7}` : null, url: `https://x.test${path}`, hostname: 'x.test', path,
        referrer: ref ? `https://${ref}/` : null, ref_domain: ref, utm_source: r() < 0.1 ? 'newsletter' : null,
        country: pick(['US', 'DE', 'CN', null]), browser: pick(['Chrome', 'Safari']), os: pick(['Windows', 'iOS']),
        device_type: pick(['desktop', 'mobile']), ip24_hash: `ip${v % 9}`, fp_hash: r() < 0.5 ? `fp${v % 11}` : null,
        asn: 13335 + (v % 3), duration_ms: ev === 'page_leave' || ev === 'page_pulse' ? Math.floor(r() * 60_000) : null,
        scroll_depth: ev === 'page_leave' ? Math.floor(r() * 100) : null,
        had_interaction: r() < 0.7 ? 1 : 0, had_pointer: r() < 0.2 ? null : r() < 0.7 ? 1 : 0,
        revenue: ev === 'signup' ? 9.5 : null, revenue_usd: ev === 'signup' ? 9.5 : null,
        bot_score: bot ? 70 + Math.floor(r() * 30) : Math.floor(r() * 40), verdict: bot ? 'bot' : r() < 0.2 ? 'suspect' : 'clean',
        bot_flags: bot ? 4 : 0, score_stage: 'realtime', lcp_ms: 1800, ts, created_at: ts,
      });
      out.push(row as unknown as EventRow);
    }
  }
  return out;
}

const SITES = ['siteAAAA', 'siteBBBB', 'siteCCCC'];

async function seedSites(d1: FakeD1) {
  for (const s of SITES) {
    await d1.prepare(`INSERT INTO sites (site_id, name, owner_id, allowed_domains, created_at, timezone) VALUES (?, ?, 'admin', '["x.test"]', 0, ?)`)
      .bind(s, s, s === 'siteBBBB' ? 'Asia/Shanghai' : 'UTC').run();
  }
}

function envWith(d1: FakeD1, ns?: FakeNS) {
  return { DB: d1 as unknown as D1Database, SITE_STORE: ns as unknown as DurableObjectNamespace, BLOCKLIST: { put: async () => undefined, get: async () => null } as unknown as KVNamespace };
}

const tableDump = (db: FakeD1 | ((q: string) => Record<string, unknown>[]), table: string, site: string) => {
  const q = `SELECT * FROM ${table} WHERE site_id = '${site}' ORDER BY 1, 2, 3`;
  return typeof db === 'function' ? db(q) : (db.db.prepare(q).all() as Record<string, unknown>[]).map((r) => ({ ...r }));
};
const strip = (rows: Record<string, unknown>[], cols = ['id']) => rows.map((r) => { const x = { ...r }; for (const c of cols) delete x[c]; return x; });

async function rollAll(db: D1Database, siteId: string, tz: string) {
  const existing = await existingEventTables(db);
  for (const day of ['2026-11-29', '2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03']) {
    const [y, m, d] = day.split('-').map(Number);
    const span = localDaySpan(tz, y, m - 1, d);
    await rollupSiteDay(db, siteId, span.day, span.startTs, span.endTs, existing, NOW);
  }
}

/** Every dashboard query for one site, as JSON. */
async function allQueries(db: D1Database, siteId: string, tz: string) {
  const p = Q.parsePeriod('7d', tz, NOW);
  const steps = [{ type: 'page', value: '/' }, { type: 'event', value: 'signup' }] as unknown as Q.FunnelStep[];
  const out: Record<string, unknown> = {};
  out.overview = await Q.overview(db, siteId, p);
  out.overviewF = await Q.overview(db, siteId, p, [{ dim: 'country', value: 'US' }]);
  out.realtime = await Q.realtime(db, siteId, NOW);
  for (const m of ['pv', 'uv', 'sessions', 'bounce_rate']) out[`ts_${m}`] = await Q.timeseries(db, siteId, m, p, 'day');
  out.ts_hour = await Q.timeseries(db, siteId, 'pv', Q.parsePeriod('24h', tz, NOW), 'hour');
  for (const dim of ['page', 'source', 'channel', 'country', 'device', 'browser', 'utm_campaign', 'entry_page', 'exit_page', 'event']) {
    try { out[`bd_${dim}`] = await Q.breakdown(db, siteId, dim, p, 20); } catch (e) { out[`bd_${dim}`] = String((e as Error).message); }
  }
  out.quality = await Q.quality(db, siteId, p);
  out.alerts = await Q.alerts(db, siteId, p);
  out.anomalies = await Q.anomalies(db, siteId);
  out.funnel = await Q.funnel(db, siteId, p, steps, []);
  out.funnelB = await Q.funnel(db, siteId, p, steps, [], { breakdown: 'source' });
  out.dropoff = await Q.funnelDropoff(db, siteId, p, steps, 0, [], 20);
  out.ctit = await Q.conversionTiming(db, siteId, p);
  out.vitals = await Q.vitals(db, siteId, p);
  out.traffic = await Q.traffic(db, siteId, p, { limit: 30 });
  out.visitors = await Q.visitorsList(db, siteId, p, { limit: 30 });
  out.profile = await Q.visitorProfile(db, siteId, 'v1_3', p);
  out.adguard = await Q.adguardImpact(db, siteId, p);
  out.edge = await Q.edge(db, siteId, p);
  return out;
}

// ---------------------------------------------------------------------------

const t = suite();

t.test('store schema has the same columns as shared/schema.sql', async () => {
  const d1 = freshD1();
  const ns = new FakeNS();
  ns.get('x');
  for (const table of [...STORE_TABLES, 'events_202607']) {
    if (table === 'events_202607') ns.sql('x', `SELECT 1`), await ns.get('x').ingest([{ ...makeEvents('x', 1, 1)[0], ts: Date.UTC(2026, 6, 2) }] as never, 15000);
    const a = (d1.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string; type: string; pk: number }[]).map((c) => `${c.name}:${c.type}:${c.pk}`).sort();
    const b = ns.sql('x', `PRAGMA table_info(${table})`).map((c) => `${c.name}:${c.type}:${c.pk}`).sort();
    eq(b, a, table);
  }
});

t.test('routing: per-site tables go to the store, D1 tables to D1, mixed refused', () => {
  eq(routeOf('SELECT COUNT(*) FROM events_202612 WHERE site_id = ?'), 'store');
  eq(routeOf('UPDATE sessions SET x = 1'), 'store');
  eq(routeOf('SELECT timezone FROM sites WHERE site_id = ?'), 'd1');
  eq(routeOf('INSERT INTO instance_settings (key) VALUES (?)'), 'd1');
  eq(routeOf("SELECT name FROM sqlite_master WHERE name GLOB 'events_*'"), 'store');
  eq(routeOf('SELECT SUM(sessions) AS sessions FROM rollup_edge_daily'), 'd1');
  let threw = false;
  try { routeOf('SELECT * FROM visitor_profiles vp JOIN sites s ON s.site_id = vp.site_id'); } catch { threw = true; }
  ok(threw, 'mixed statement must throw');
});

t.test('merged upserts == one event at a time (sessions, profiles, identities)', async () => {
  const rows = SITES.flatMap((s, i) => makeEvents(s, i + 1, 300));
  const a = freshD1(); await seedSites(a);
  const b = freshD1(); await seedSites(b);
  for (const r of rows) await writeD1(a as unknown as D1Database, [r]);          // old shape: one event per batch
  for (let i = 0; i < rows.length; i += 100) await writeD1(b as unknown as D1Database, rows.slice(i, i + 100));
  for (const table of ['sessions', 'visitor_profiles', 'identities', 'events_202611', 'events_202612']) {
    for (const s of SITES) eq(strip(tableDump(b, table, s)), strip(tableDump(a, table, s)), `${table} ${s}`);
  }
  ok(b.statements < a.statements * 0.8, `fewer statements (${b.statements} vs ${a.statements})`);
});

t.test('redelivery is a no-op (D1 and store), counters included', async () => {
  const rows = makeEvents('siteAAAA', 7, 200);
  const d1 = freshD1(); await seedSites(d1);
  await writeD1(d1 as unknown as D1Database, rows.slice(0, 120));
  const before = tableDump(d1, 'sessions', 'siteAAAA');
  const r = await writeD1(d1 as unknown as D1Database, rows.slice(0, 120));
  eq(r.fresh, 0, 'fresh on redelivery');
  eq(tableDump(d1, 'sessions', 'siteAAAA'), before, 'sessions unchanged');
  const ns = new FakeNS();
  const st = ns.get('siteAAAA');
  await st.ingest(rows, 15000);
  const s1 = ns.sql('siteAAAA', 'SELECT * FROM sessions ORDER BY session_id');
  const again = await st.ingest(rows, 15000);
  eq(again.fresh, 0, 'store fresh on redelivery');
  eq(ns.sql('siteAAAA', 'SELECT * FROM sessions ORDER BY session_id'), s1, 'store sessions unchanged');
  // and the store holds exactly what D1 holds for the same events
  await writeD1(d1 as unknown as D1Database, rows);
  eq(strip(ns.sql('siteAAAA', 'SELECT * FROM visitor_profiles ORDER BY 1, 2, 3')), strip(tableDump(d1, 'visitor_profiles', 'siteAAAA')), 'profiles D1 vs store');
});

t.test('every dashboard query answers the same from D1 and from the store', async () => {
  const site = 'siteBBBB';
  const tz = 'Asia/Shanghai';
  const rows = makeEvents(site, 3, 500);
  const d1 = freshD1(); await seedSites(d1);
  await writeD1(d1 as unknown as D1Database, rows);
  await rollAll(d1 as unknown as D1Database, site, tz);

  const d1b = freshD1(); await seedSites(d1b);
  const ns = new FakeNS();
  await ns.get(site).ingest(rows, 15000);
  const env = envWith(d1b, ns);
  const routed = routedDb(env, site);
  await rollAll(routed, site, tz);
  const a = await allQueries(d1 as unknown as D1Database, site, tz);
  const b = await allQueries(routed, site, tz);
  for (const k of Object.keys(a)) eq(b[k], a[k], k);
  // nothing per-site leaked into D1
  eq((d1b.db.prepare(`SELECT COUNT(*) AS n FROM sessions`).get() as { n: number }).n, 0, 'D1 sessions');
});

t.test('consumer: routes by mode, writes both during a move, retries only failed messages', async () => {
  const d1 = freshD1(); await seedSites(d1);
  const ns = new FakeNS();
  d1.db.exec(`UPDATE sites SET store = 'do' WHERE site_id = 'siteAAAA'; UPDATE sites SET store = 'd1>do' WHERE site_id = 'siteBBBB'`);
  SITES.forEach(forgetStoreMode);
  const rows = SITES.flatMap((s, i) => makeEvents(s, 20 + i, 60));
  const acked: string[] = []; const retried: string[] = [];
  const msgs = rows.map((r, i) => ({ id: String(i), body: i % 2 ? { v: 2, rows: [r] } : r, attempts: 1, ack() { acked.push(this.id); }, retry() { retried.push(this.id); } }));
  await consumer.queue({ messages: msgs, ackAll() {}, retryAll() {} } as never, envWith(d1, ns) as never);
  eq(retried.length, 0, 'no retries');
  eq(acked.length, msgs.length, 'all acked');
  const cnt = (db: FakeD1, site: string) => (db.db.prepare(`SELECT name FROM sqlite_master WHERE name GLOB 'events_[0-9]*' AND type = 'table'`).all() as { name: string }[])
    .reduce((n, t) => n + (db.db.prepare(`SELECT COUNT(*) AS n FROM ${t.name} WHERE site_id = ?`).get(site) as { n: number }).n, 0);
  const cntDo = (site: string) => ns.objects.has(site) ? ns.sql(site, `SELECT name FROM sqlite_master WHERE name GLOB 'events_*'`).reduce((n, t) => n + Number(ns.sql(site, `SELECT COUNT(*) AS n FROM ${t.name}`)[0].n), 0) : 0;
  eq([cnt(d1, 'siteAAAA'), cntDo('siteAAAA')], [0, 60], 'do site');
  eq([cnt(d1, 'siteBBBB'), cntDo('siteBBBB')], [60, 60], 'dual site');
  eq([cnt(d1, 'siteCCCC'), cntDo('siteCCCC')], [60, 0], 'd1 site');

  // a store that fails: only that site's messages are retried
  const bad = new FakeNS();
  const get = bad.get.bind(bad);
  bad.get = (id: string) => ({ ...get(id), ingest: async () => { throw Object.assign(new Error('Durable Object is overloaded'), { overloaded: true }); } });
  acked.length = 0; retried.length = 0;
  const more = SITES.flatMap((s, i) => makeEvents(s, 40 + i, 10));
  const msgs2 = more.map((r, i) => ({ id: r.site_id + i, body: r, attempts: 2, ack() { acked.push(this.id); }, retry(o: { delaySeconds: number }) { retried.push(`${this.id}@${o.delaySeconds}`); } }));
  await consumer.queue({ messages: msgs2, ackAll() {}, retryAll() {} } as never, envWith(d1, bad) as never);
  ok(retried.every((x) => x.startsWith('siteAAAA') || x.startsWith('siteBBBB')), 'only store sites retried');
  eq(retried.length, 20, 'retried');
  ok(retried.every((x) => x.endsWith('@60')), 'overloaded backoff');
});

t.test('move D1 → own store → D1: nothing lost, mirrored events counted once', async () => {
  const site = 'siteAAAA';
  const d1 = freshD1(); await seedSites(d1);
  const ns = new FakeNS();
  const env = envWith(d1, ns);
  const history = makeEvents(site, 5, 600);
  const late = makeEvents(site, 6, 120).map((r) => ({ ...r, eid: 'late-' + r.eid }));
  await writeD1(d1 as unknown as D1Database, history);
  await rollAll(d1 as unknown as D1Database, site, 'UTC');
  const reference = await allQueries(d1 as unknown as D1Database, site, 'UTC');
  const refSessions = strip(tableDump(d1, 'sessions', site));

  let clock = NOW;
  const now = () => clock;
  await startMove(env, site, 'do', clock);
  eq((await readMove(env, site))!.phase, 'wait');
  clock += 10 * 60_000;
  // events arriving during the move go to both stores (the consumer's job)
  forgetStoreMode(site);
  const half = late.slice(0, 60);
  const msgs = half.map((r, i) => ({ id: String(i), body: r, attempts: 1, ack() {}, retry() { throw new Error('unexpected retry'); } }));
  await consumer.queue({ messages: msgs, ackAll() {}, retryAll() {} } as never, env as never);
  // copy in small budgets, like the 5-minute cron
  for (let i = 0; i < 200 && (await readMove(env, site))!.phase !== 'settle'; i++) { await runMoves(env, 1, now); clock += 1; }
  eq((await readMove(env, site))!.phase, 'settle', 'copied');
  clock += 26 * 3600_000; // every pre-move session has closed
  for (let i = 0; i < 200 && (await readMove(env, site))!.phase !== 'cleanup'; i++) { await runMoves(env, 50, now); clock += 1; }
  const m = (await readMove(env, site))!;
  eq(m.phase, 'cleanup', `flipped (${m.error})`);
  forgetStoreMode(site);
  eq((d1.db.prepare('SELECT store FROM sites WHERE site_id = ?').get(site) as { store: string }).store, 'do');

  // the store now answers exactly like D1 did, plus the mirrored events
  const ref2 = freshD1(); await seedSites(ref2);
  await writeD1(ref2 as unknown as D1Database, [...history, ...half]);
  await rollAll(ref2 as unknown as D1Database, site, 'UTC');
  const want = await allQueries(ref2 as unknown as D1Database, site, 'UTC');
  const routed = await siteDb(env, site);
  await rollAll(routed, site, 'UTC');
  const got = await allQueries(routed, site, 'UTC');
  for (const k of Object.keys(want)) eq(got[k], want[k], `after move: ${k}`);
  ok(JSON.stringify(reference.overview) !== JSON.stringify(want.overview), 'sanity: mirrored events changed the totals');
  eq(strip(ns.sql(site, `SELECT * FROM sessions ORDER BY 1, 2, 3`)), strip(tableDump(ref2, 'sessions', site)), 'sessions');
  ok(refSessions.length > 0, 'had sessions');

  // cleanup removes the D1 copy after the keep window, rollups stay for cross-site views
  clock += 25 * 3600_000;
  for (let i = 0; i < 50 && (await readMove(env, site))!.phase !== 'done'; i++) await runMoves(env, 50, now);
  eq((await readMove(env, site))!.phase, 'done');
  eq((d1.db.prepare(`SELECT COUNT(*) AS n FROM sessions WHERE site_id = ?`).get(site) as { n: number }).n, 0, 'D1 sessions cleaned');
  ok((d1.db.prepare(`SELECT COUNT(*) AS n FROM rollup_site_daily WHERE site_id = ?`).get(site) as { n: number }).n > 0, 'D1 rollups kept');

  // and back to D1
  await startMove(env, site, 'd1', clock);
  clock += 10 * 60_000;
  for (let i = 0; i < 400 && (await readMove(env, site))!.phase !== 'settle'; i++) { await runMoves(env, 1, now); clock += 1; }
  clock += 26 * 3600_000;
  for (let i = 0; i < 400 && (await readMove(env, site))!.phase !== 'cleanup'; i++) { await runMoves(env, 50, now); clock += 1; }
  forgetStoreMode(site);
  eq((d1.db.prepare('SELECT store FROM sites WHERE site_id = ?').get(site) as { store: string }).store, 'd1', 'back in D1');
  const back = await allQueries(d1 as unknown as D1Database, site, 'UTC');
  for (const k of Object.keys(want)) eq(back[k], want[k], `after moving back: ${k}`);
  clock += 25 * 3600_000;
  for (let i = 0; i < 10 && (await readMove(env, site))!.phase !== 'done'; i++) await runMoves(env, 50, now);
  eq(ns.sql(site, `SELECT COUNT(*) AS n FROM sessions`)[0].n, 0, 'store wiped');
});

t.test('cancel puts the site back and removes the partial copy', async () => {
  const site = 'siteCCCC';
  const d1 = freshD1(); await seedSites(d1);
  const ns = new FakeNS();
  const env = envWith(d1, ns);
  await writeD1(d1 as unknown as D1Database, makeEvents(site, 9, 200));
  let clock = NOW;
  await startMove(env, site, 'do', clock);
  clock += 10 * 60_000;
  await runMoves(env, 1, () => clock);
  await cancelMove(env, site, clock);
  forgetStoreMode(site);
  eq((d1.db.prepare('SELECT store FROM sites WHERE site_id = ?').get(site) as { store: string }).store, 'd1');
  clock += 10 * 60_000;
  await runMoves(env, 50, () => clock);
  const m = (await readMove(env, site))!;
  eq([m.phase, m.error], ['failed', 'cancelled']);
  eq(ns.sql(site, `SELECT COUNT(*) AS n FROM sessions`)[0].n, 0, 'partial copy wiped');
});

t.test('cron jobs run for D1 sites and store sites side by side', async () => {
  const d1 = freshD1(); await seedSites(d1);
  const ns = new FakeNS();
  const env = envWith(d1, ns);
  d1.db.exec(`UPDATE sites SET store = 'do' WHERE site_id = 'siteAAAA'`);
  SITES.forEach(forgetStoreMode);
  // recent traffic so today's rollups and the batch window have rows
  const shift = (rows: EventRow[]) => rows.map((r) => ({ ...r, ts: r.ts - T0 + Date.now() - 2 * 86400_000, created_at: r.ts }));
  const a = shift(makeEvents('siteAAAA', 31, 200));
  await ns.get('siteAAAA').ingest(a, 15000);
  await writeD1(d1 as unknown as D1Database, shift(makeEvents('siteCCCC', 32, 200)));
  await runHourlyRollup(env as never);
  await runDailyBatch(env as never);
  await runAnomalyDetection(env as never);
  const r = await runRetentionPurge(env as never);
  eq(r.errors, [], 'retention errors');
  ok((d1.db.prepare(`SELECT COUNT(*) AS n FROM rollup_site_daily WHERE site_id = 'siteAAAA'`).get() as { n: number }).n > 0, 'store rollups copied to D1');
  ok(Number(ns.sql('siteAAAA', `SELECT COUNT(*) AS n FROM rollup_site_daily`)[0].n) > 0, 'store rollups in store');
  ok((d1.db.prepare(`SELECT value FROM instance_settings WHERE key = 'batch_wm_clusters_ts:siteAAAA'`).get() as { value: string } | undefined), 'store batch watermark');
  // the cross-site summary reads D1 for the past and each store for today
  const sum = await Q.sitesSummary(env.DB, SITES.map((s) => ({ site_id: s, timezone: 'UTC' })), '7d', (id) => siteDb(env, id));
  const A = sum.sites.find((s) => s.site_id === 'siteAAAA')!;
  ok(A.pv > 0, 'store site has pageviews in the summary');
});

export default () => t.run();
