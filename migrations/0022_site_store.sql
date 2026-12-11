-- ============================================================================
-- Per-site stores (Durable Objects) — docs/SCALING.md.
--
-- One D1 database runs one query at a time for the whole deployment, so a busy
-- site slowed ingestion and dashboards for every site, and all sites shared one
-- 10 GB ceiling. A site can now keep its raw events, sessions, identities,
-- visitor profiles and daily rollups in its own SQLite-backed Durable Object.
--
--   sites.store        where the site's analytics live:
--                        d1     (default) D1
--                        d1>do  moving into its store: written to both, read from D1
--                        do     its store
--                        do>d1  moving back: written to both, read from the store
--   site_store_moves   one row per move, driven by the cron mover
--                      (workers/cron, every 5 minutes; shared/storemove.ts)
--
-- Nothing changes for a site until its owner starts a move in the console.
-- ============================================================================

ALTER TABLE sites ADD COLUMN store TEXT NOT NULL DEFAULT 'd1';

CREATE TABLE site_store_moves (
  site_id     TEXT PRIMARY KEY,
  target      TEXT NOT NULL,             -- 'do' | 'd1'
  phase       TEXT NOT NULL,             -- wait | copy | settle | final | cleanup | done | failed
  since       INTEGER NOT NULL,          -- every isolate writes both stores from here on
  state       TEXT,                      -- JSON: copy cursors, counts, verification
  lease_until INTEGER NOT NULL DEFAULT 0,
  started_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  finished_at INTEGER,
  error       TEXT
);
