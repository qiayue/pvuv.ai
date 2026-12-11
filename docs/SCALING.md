# Scaling pvuv.ai: per-site stores

*中文版：[scaling-plan.zh-CN.md](./scaling-plan.zh-CN.md)*

A default deployment keeps everything in one D1 database. D1 runs one query at a
time per database, so every site on the instance shares one write lane. A
single busy site slows ingestion, dashboards and cron jobs for every other site,
and the whole instance has one 10 GB ceiling.

Since this release a site can instead keep its visitor data in **its own
SQLite-backed Durable Object** (a *site store*). The design follows the one the
GeFeiSites engine uses in production for the same problem.

Limits below were checked against Cloudflare's docs on 2026-12-11:
[D1 limits](https://developers.cloudflare.com/d1/platform/limits/),
[Durable Objects limits](https://developers.cloudflare.com/durable-objects/platform/limits/),
[Queues limits](https://developers.cloudflare.com/queues/platform/limits/).
Pricing is not repeated here; see Cloudflare's pricing pages.

## What moves and what stays

| Stays in D1 (control plane) | Moves to the site's store |
|---|---|
| users, sites, tokens, settings, funnels, anomaly reports, cluster flags, edge stats | `events_YYYYMM`, `sessions`, `identities`, `visitor_profiles` |
| a **copy** of the site's rollups (`rollup_*`), refreshed hourly, so the sites list and cross-site ranking still come from one query | `rollup_page_daily`, `rollup_source_daily`, `rollup_site_daily` (the store's own copy) |

Each store is an object of one class, `SiteStore` (`shared/sitestore.ts`),
named after the site id. Its schema is in `shared/store-schema.ts`, an
append-only list of the same `CREATE` statements as `shared/schema.sql`. A
store creates its tables on first use. A missing table or column (for example a
store created before a later release added a column) is repaired on the spot and
the statement retried.

The dashboard's SQL is unchanged. `siteDb(env, siteId)` (`shared/store.ts`)
returns a D1-compatible client that sends each statement to the store or to D1
by the tables it names (`RoutedDb`). A statement that joins a per-site table
with a D1 table throws instead of silently reading the wrong database.

## Store modes

`sites.store` (migration 0022) says where a site's data lives:

| Mode | Reads from | Writes to |
|---|---|---|
| `d1` (default) | D1 | D1 |
| `d1>do` | D1 | both (moving to its own store) |
| `do` | its store | its store |
| `do>d1` | its store | both (moving back to D1) |

Workers cache a site's mode for 60 s, so a mode change takes up to a minute to
reach every isolate. The move procedure waits that out before it relies on it.

## Moving a site

In the console: ⚙ Settings → **Storage & retention** → *Per-site stores*. Click
*Move to own store* on a site (or *Move back to D1*, or *Cancel*). The same is
available at `POST /api/sites/:id/store` with `{"action": "to_do" | "to_d1" | "cancel"}`.

The cron worker's `*/5 * * * *` trigger works through the move in bounded
chunks and resumes where it stopped (`shared/storemove.ts`):

1. **wait**: the mode becomes `d1>do`. After 60 s every new event is written to both sides.
2. **copy**: the site's history is copied in chunks of 400 rows. Events are
   copied by `eid` (exactly once), sessions whole, and visitor profiles and
   identities are merged.
3. **settle**: wait until every session that started before the move has closed.
4. **final**: re-copy what may have changed meanwhile (re-verdicted events,
   sessions that were open, recent profiles, rollups). Then count events per
   month on both sides. If the new side has fewer, it goes back to *copy*; after
   3 failed checks the move is abandoned and the site stays where it was. When
   the counts match, the mode flips to `do`.
5. **cleanup**: 24 hours later the old side's raw data is deleted (D1 keeps the
   rollup copy). Until then a move back loses nothing.

A move takes about a day end to end, mostly waiting. The site keeps working
throughout: the dashboard reads the old side until the flip.

## Write path changes (all sites, including D1 ones)

These help a plain single-D1 deployment too:

- **ingest** sends one queue message per request (`{v: 2, rows}`) instead of
  one per event, and caches site config (30 s) and blocklist answers (60 s) in
  memory. Logs are sampled at 10% (`head_sampling_rate`).
- **consumer** takes batches of 100 and writes each batch in one atomic D1
  `batch()`. It first reads which `eid`s are already stored, so a redelivered
  message changes nothing, counters included. Sessions, profiles and identities
  are upserted **once per session / visitor per batch** with the same result as
  applying the events one by one. A session with a pageview and five pulses
  costs one session upsert, not six.
- Failures retry **only the affected messages**, with backoff: 5 s doubling to
  300 s, or 30 s doubling to 600 s when a store reports it is overloaded. One
  slow store does not hold up the rest of the batch.
- Each batch logs one `consumer_writes …` line (events, fresh rows, rows
  written, stores touched, retries), so you can see where the write budget goes.

## Cron jobs

The rollup, daily batch, anomaly detection and retention purge run for D1 sites
as before, then once per own-store site inside that site's store. The daily
batch keeps a separate watermark per store (`batch_wm_*:<site id>`). Population
clusters (shared fingerprints, /24 farms) are found **within** each store and
within D1, but not across them: a farm that hits several own-store sites is
detected on each site separately.

## Which sites should move

Move a site when it is busy enough to slow the others: sustained hundreds of
events per second, or a large share of D1's size. Small sites are fine in D1,
and moving them gains nothing. The Storage panel shows each store's size.

## Not done, and why

- **Sharding one site across several objects.** GeFeiSites shards a hot site
  into `site#s<k>` objects. Here every dashboard query would need a
  fan-out-and-merge rewrite (≈25 query functions with distinct counts,
  medians and funnels), and that is much easier to get wrong than the move
  above. A store takes roughly 1,000 requests/s, and the consumer sends it
  up to 100 events per request. So the request limit is not what a hot site
  hits first. It is one SQLite database's write speed, which has not been
  benchmarked yet, and the queue's own 5,000 messages/s.
- **Dropping event indexes** needs `EXPLAIN` on real data. Not without measurements.
- **A slower `page_pulse` cadence** would cut writes but change what dwell time
  measures. That is a product decision.

## Upgrading

See [DEPLOY.md → Updating a deployment](../DEPLOY.md#updating-a-deployment):
apply migration 0022, then **deploy the consumer first** (it hosts the
`SiteStore` class the other workers bind to, and it understands both the old
and the new queue message shape), then the rest.

## Tests

`npm test` runs `test/*.test.ts` on Node's built-in SQLite (Node 22+), with no
Cloudflare account. It checks that:

- D1 and a store hold the same schema;
- batched upserts equal per-event writes;
- redelivery changes nothing;
- every dashboard query answers identically from D1 and from a store;
- the consumer routes by mode;
- a full D1 → store → D1 move loses nothing;
- the cron jobs run with mixed sites.
