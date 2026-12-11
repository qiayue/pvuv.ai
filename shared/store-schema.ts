/**
 * Schema of a site's own store (one SQLite-backed Durable Object per site,
 * shared/sitestore.ts). It holds exactly the PER-SITE tables of the D1 schema —
 * raw events (monthly partitions, created on demand from shared/events.ts),
 * sessions, identities, visitor_profiles and the three daily rollups — with the
 * same columns, so every query in workers/api/src/queries.ts and the cron jobs
 * runs unchanged against either store.
 *
 * KEEP IN SYNC with shared/schema.sql: test/store.test.mjs creates both and
 * compares every table's columns.
 *
 * Append-only list. A store records how many statements it has run and runs
 * only the new ones on its next start, so a later column is added by appending
 * an `ALTER TABLE … ADD COLUMN` here (an already-present column is skipped).
 * Never edit or reorder an entry that has shipped.
 */

export const STORE_SCHEMA: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS sessions (
    session_id   TEXT NOT NULL,
    site_id      TEXT NOT NULL,
    visitor_id   TEXT NOT NULL,
    user_id      TEXT,
    entry_page   TEXT, exit_page TEXT, entry_host TEXT,
    pageviews INTEGER DEFAULT 0, events_count INTEGER DEFAULT 0,
    duration_ms INTEGER DEFAULT 0, had_interaction INTEGER DEFAULT 0,
    had_pointer INTEGER,
    is_bounce INTEGER,
    source TEXT, medium TEXT, campaign TEXT, referrer TEXT,
    country TEXT, device_type TEXT,
    bot_score INTEGER DEFAULT 0, verdict TEXT DEFAULT 'clean', bot_flags INTEGER DEFAULT 0,
    started_at INTEGER NOT NULL, last_active_at INTEGER NOT NULL,
    last_pageview_at INTEGER,
    channel TEXT,
    PRIMARY KEY (site_id, session_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_sess_site ON sessions(site_id, started_at)`,
  `CREATE INDEX IF NOT EXISTS idx_sess_visitor ON sessions(site_id, visitor_id)`,
  `CREATE TABLE IF NOT EXISTS identities (
    site_id TEXT NOT NULL, user_id TEXT NOT NULL, visitor_id TEXT NOT NULL,
    traits TEXT, first_seen INTEGER, last_seen INTEGER,
    PRIMARY KEY (site_id, user_id, visitor_id)
  )`,
  `CREATE TABLE IF NOT EXISTS visitor_profiles (
    site_id TEXT NOT NULL, visitor_id TEXT NOT NULL,
    events_count INTEGER DEFAULT 0, sessions_count INTEGER DEFAULT 0,
    interval_mean REAL, interval_m2 REAL, interval_cv REAL,
    interval_n INTEGER NOT NULL DEFAULT 0,
    active_hours INTEGER,
    fp_hash TEXT, ip24_hash TEXT, asn INTEGER,
    bot_score INTEGER DEFAULT 0, verdict TEXT DEFAULT 'clean',
    first_seen INTEGER, last_seen INTEGER,
    PRIMARY KEY (site_id, visitor_id)
  )`,
  `CREATE TABLE IF NOT EXISTS rollup_page_daily (
    site_id TEXT, day TEXT, hostname TEXT, path TEXT,
    pv INTEGER DEFAULT 0, uv INTEGER DEFAULT 0, sessions INTEGER DEFAULT 0,
    bounces INTEGER DEFAULT 0, total_duration_ms INTEGER DEFAULT 0,
    pv_clean INTEGER DEFAULT 0, uv_clean INTEGER DEFAULT 0,
    PRIMARY KEY (site_id, day, hostname, path)
  )`,
  `CREATE TABLE IF NOT EXISTS rollup_source_daily (
    site_id TEXT, day TEXT, source TEXT, medium TEXT, campaign TEXT,
    pv INTEGER DEFAULT 0, uv INTEGER DEFAULT 0, sessions INTEGER DEFAULT 0,
    conversions INTEGER DEFAULT 0, revenue_usd REAL DEFAULT 0,
    pv_clean INTEGER DEFAULT 0, uv_clean INTEGER DEFAULT 0,
    PRIMARY KEY (site_id, day, source, medium, campaign)
  )`,
  `CREATE TABLE IF NOT EXISTS rollup_site_daily (
    site_id TEXT, day TEXT,
    pv INTEGER DEFAULT 0, uv INTEGER DEFAULT 0, sessions INTEGER DEFAULT 0,
    bounce_rate REAL,
    bounce_rate_single REAL,
    avg_duration_ms INTEGER,
    visit_duration_ms INTEGER,
    bot_count INTEGER DEFAULT 0, suspect_count INTEGER DEFAULT 0,
    crawler_count INTEGER DEFAULT 0, clean_count INTEGER DEFAULT 0,
    conversions INTEGER DEFAULT 0, revenue_usd REAL DEFAULT 0,
    dc_pv INTEGER DEFAULT 0, zero_pv INTEGER DEFAULT 0,
    fake_pv INTEGER DEFAULT 0, search_ref_pv INTEGER DEFAULT 0,
    clean_eng_pv INTEGER DEFAULT 0, suspect_eng_pv INTEGER DEFAULT 0,
    bot_eng_pv INTEGER DEFAULT 0, crawler_eng_pv INTEGER DEFAULT 0,
    PRIMARY KEY (site_id, day)
  )`,
];

/** The per-site tables a store holds (besides the events_YYYYMM partitions).
 *  Everything else — sites, users, api_tokens, funnels, instance_settings,
 *  cluster_flags, anomaly_reports, ai_reports, rollup_edge_* — stays in D1. */
export const STORE_TABLES = [
  'sessions', 'identities', 'visitor_profiles',
  'rollup_page_daily', 'rollup_source_daily', 'rollup_site_daily',
] as const;

export const ROLLUP_TABLES = ['rollup_site_daily', 'rollup_page_daily', 'rollup_source_daily'] as const;
