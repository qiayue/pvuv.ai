/**
 * The statements the consumer writes for a set of NEW events — shared by the
 * D1 path (workers/consumer) and the per-site store (shared/sitestore.ts), so
 * both stores are written by exactly the same SQL.
 *
 * Merged per key: a queue batch usually carries several events of one session
 * (the pageview, page_pulse carriers, page_leave), and of one visitor. Instead
 * of one sessions upsert + one visitor_profiles upsert PER EVENT, all events of
 * a session become ONE sessions upsert and all events of a visitor ONE profile
 * upsert. The merged statement leaves the row exactly as applying the events
 * one by one, in order, would have (see the field-by-field notes below), so it
 * is only fewer statements — D1 is single-threaded, so fewer statements is
 * directly more throughput.
 *
 * Callers pass only events that are NEW to the store (their eid was not there
 * yet): that is what makes the additive counters exactly-once under queue
 * redelivery.
 */

import { monthSuffix, eventInsertSQL, eventRowValues, isConversion, type EventRow } from './events';
import { classifyChannel } from './channel';
import { SESSION_MAX_SPAN_MS } from './ids';
import type { Q } from './store';

/** Bounce definition (§9.3, GA4-style inverse): engaged = 2nd pageview OR
 *  dwell ≥ site threshold OR any custom event; bounce = not engaged. */
export const DEFAULT_ENGAGED_MS = 15_000;

const nul = (v: unknown) => (v === undefined ? null : v);

export function eventInsert(row: EventRow): Q {
  return { sql: eventInsertSQL(monthSuffix(row.ts)), params: eventRowValues(row).map(nul) };
}

/** Drop rows whose eid repeats an earlier row of the same list (a resend by
 *  the browser can land in the same batch). */
export function dedupeByEid(rows: EventRow[]): EventRow[] {
  const seen = new Set<string>();
  return rows.filter((r) => {
    if (!r.eid) return true;
    if (seen.has(r.eid)) return false;
    seen.add(r.eid);
    return true;
  });
}

function groupBy<T>(rows: T[], key: (r: T) => string): T[][] {
  const m = new Map<string, T[]>();
  for (const r of rows) {
    const k = key(r);
    const g = m.get(k);
    if (g) g.push(r); else m.set(k, [r]);
  }
  return [...m.values()];
}

/** Highest score of the group, and the verdict of the FIRST row reaching it —
 *  what the sequential "strict > keeps the verdict" rule ends with. */
function topVerdict(rows: EventRow[]): { score: number; verdict: string } {
  let score = rows[0].bot_score;
  let verdict = rows[0].verdict as string;
  for (const r of rows) if (r.bot_score > score) { score = r.bot_score; verdict = r.verdict; }
  return { score, verdict };
}

const lastNonNull = <T>(vals: (T | null | undefined)[]): T | null => {
  for (let i = vals.length - 1; i >= 0; i--) if (vals[i] != null) return vals[i] as T;
  return null;
};

// ---------------------------------------------------------------------------
// sessions
// ---------------------------------------------------------------------------

export function sessionUpsert(rows: EventRow[], engagedMs: number): Q {
  const first = rows[0];
  const pvs = rows.filter((r) => r.event === 'pageview');
  const pvSum = pvs.length;
  const counted = rows.filter((r) => r.event !== 'page_pulse').length;
  const durSum = rows.reduce((s, r) => s + (r.duration_ms ?? 0), 0);
  const customAny = rows.some((r) => isConversion(r.event)) ? 1 : 0;
  const hadInteraction = rows.reduce((m, r) => Math.max(m, r.had_interaction ?? 0), 0);
  const pointers = rows.map((r) => r.had_pointer).filter((v) => v != null) as number[];
  const hadPointer = pointers.length ? Math.max(...pointers) : null;
  const top = topVerdict(rows);
  const flags = rows.reduce((f, r) => f | (r.bot_flags ?? 0), 0);
  const lastActive = rows.reduce((m, r) => Math.max(m, r.ts), 0);
  const maxPvTs = pvSum ? pvs.reduce((m, r) => Math.max(m, r.ts), 0) : null;
  // exit page: the last pageview's path. On insert the first event seeds it.
  const lastPvPath = pvSum ? pvs[pvs.length - 1].path : null;
  const laterPvs = rows.slice(1).filter((r) => r.event === 'pageview');
  const insertExit = laterPvs.length ? laterPvs[laterPvs.length - 1].path : first.path;
  const userId = lastNonNull(rows.map((r) => r.user_id));
  const initialBounce = (pvSum >= 2 || durSum >= engagedMs || customAny) ? 0 : 1;

  return {
    sql: `
    INSERT INTO sessions (
      session_id, site_id, visitor_id, user_id,
      entry_page, exit_page, entry_host, pageviews, events_count, duration_ms,
      had_interaction, had_pointer, is_bounce,
      source, medium, campaign, referrer, country, device_type,
      bot_score, verdict, bot_flags, started_at, last_active_at, last_pageview_at, channel
    ) VALUES (?1, ?2, ?3, ?4, ?5, ?27, ?21, ?6, ?25, MIN(?7, ${SESSION_MAX_SPAN_MS}), ?8, ?26, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?29, ?23, ?24)
    ON CONFLICT(site_id, session_id) DO UPDATE SET
      user_id          = COALESCE(excluded.user_id, sessions.user_id),
      exit_page        = COALESCE(?28, sessions.exit_page),
      last_pageview_at = CASE WHEN ?6 > 0 THEN MAX(COALESCE(sessions.last_pageview_at, 0), ?23) ELSE sessions.last_pageview_at END,
      pageviews        = sessions.pageviews + ?6,
      events_count     = sessions.events_count + ?25,
      -- clamped: a backgrounded tab keeps sending page_pulse; a session cannot
      -- outlive its own span (production once held sessions of several days)
      duration_ms      = MIN(sessions.duration_ms + ?7, ${SESSION_MAX_SPAN_MS}),
      had_interaction  = MAX(sessions.had_interaction, excluded.had_interaction),
      -- tri-state: stays NULL only while NEITHER side has ever reported
      had_pointer      = CASE
                           WHEN sessions.had_pointer IS NULL AND excluded.had_pointer IS NULL THEN NULL
                           ELSE MAX(COALESCE(sessions.had_pointer, 0), COALESCE(excluded.had_pointer, 0))
                         END,
      is_bounce        = CASE
                           WHEN sessions.pageviews + ?6 >= 2 THEN 0
                           WHEN sessions.duration_ms + ?7 >= ?22 THEN 0
                           WHEN ?20 = 1 THEN 0
                           ELSE sessions.is_bounce
                         END,
      bot_score        = MAX(sessions.bot_score, excluded.bot_score),
      bot_flags        = sessions.bot_flags | excluded.bot_flags,
      -- keep the verdict of the highest-scoring event; ties keep the existing
      verdict          = CASE WHEN excluded.bot_score > sessions.bot_score
                              THEN excluded.verdict ELSE sessions.verdict END,
      last_active_at   = MAX(sessions.last_active_at, excluded.last_active_at)`,
    params: [
      first.session_id,                       // 1
      first.site_id,                          // 2
      first.visitor_id,                       // 3
      userId,                                 // 4
      first.path,                             // 5 entry page
      pvSum,                                  // 6 pageviews added
      durSum,                                 // 7 duration added
      hadInteraction,                         // 8
      initialBounce,                          // 9
      nul(first.utm_source ?? first.ref_domain), // 10 source
      nul(first.utm_medium),                  // 11
      nul(first.utm_campaign),                // 12
      nul(first.referrer),                    // 13
      nul(first.country),                     // 14
      nul(first.device_type),                 // 15
      top.score,                              // 16
      top.verdict,                            // 17
      flags,                                  // 18
      first.ts,                               // 19 started_at
      customAny,                              // 20
      first.hostname,                         // 21 entry_host
      engagedMs,                              // 22
      maxPvTs,                                // 23 last_pageview_at
      classifyChannel({                       // 24 channel (session-level, first touch)
        refDomain: first.ref_domain, utmSource: first.utm_source,
        utmMedium: first.utm_medium, clickIdType: first.click_id_type,
      }),
      counted,                                // 25 events_count added
      hadPointer,                             // 26
      insertExit,                             // 27 exit page on insert
      lastPvPath,                             // 28 exit page on update (NULL = keep)
      lastActive,                             // 29 last_active_at
    ],
  };
}

// ---------------------------------------------------------------------------
// identities: user ↔ visitor map, only for events carrying a user_id
// ---------------------------------------------------------------------------

export function identityUpsert(rows: EventRow[]): Q {
  const first = rows[0];
  const last = rows.reduce((m, r) => Math.max(m, r.ts), 0);
  return {
    sql: `
    INSERT INTO identities (site_id, user_id, visitor_id, traits, first_seen, last_seen)
    VALUES (?1, ?2, ?3, NULL, ?4, ?5)
    ON CONFLICT(site_id, user_id, visitor_id) DO UPDATE SET
      last_seen = MAX(identities.last_seen, excluded.last_seen)`,
    params: [first.site_id, first.user_id, first.visitor_id, first.ts, last],
  };
}

// ---------------------------------------------------------------------------
// visitor_profiles: cheap incremental fields only (interval stats and
// sessions_count belong to the daily batch)
// ---------------------------------------------------------------------------

export function profileUpsert(rows: EventRow[]): Q {
  const first = rows[0];
  const counted = rows.filter((r) => r.event !== 'page_pulse').length;
  const top = topVerdict(rows);
  const firstSeen = rows.reduce((m, r) => Math.min(m, r.ts), Infinity);
  const lastSeen = rows.reduce((m, r) => Math.max(m, r.ts), 0);
  return {
    sql: `
    INSERT INTO visitor_profiles (
      site_id, visitor_id, events_count, sessions_count,
      fp_hash, ip24_hash, asn, bot_score, verdict, first_seen, last_seen
    ) VALUES (?1, ?2, ?9, 0, ?3, ?4, ?5, ?6, ?7, ?8, ?10)
    ON CONFLICT(site_id, visitor_id) DO UPDATE SET
      events_count = visitor_profiles.events_count + ?9,
      fp_hash      = COALESCE(excluded.fp_hash, visitor_profiles.fp_hash),
      ip24_hash    = COALESCE(excluded.ip24_hash, visitor_profiles.ip24_hash),
      asn          = COALESCE(excluded.asn, visitor_profiles.asn),
      bot_score    = MAX(visitor_profiles.bot_score, excluded.bot_score),
      verdict      = CASE WHEN excluded.bot_score > visitor_profiles.bot_score
                          THEN excluded.verdict ELSE visitor_profiles.verdict END,
      first_seen   = MIN(visitor_profiles.first_seen, excluded.first_seen),
      last_seen    = MAX(visitor_profiles.last_seen, excluded.last_seen)`,
    params: [
      first.site_id, first.visitor_id,
      lastNonNull(rows.map((r) => r.fp_hash)),
      lastNonNull(rows.map((r) => r.ip24_hash)),
      lastNonNull(rows.map((r) => r.asn)),
      top.score, top.verdict, firstSeen,
      counted, lastSeen,
    ],
  };
}

/** sessions / identities / profiles upserts for a list of NEW events (in
 *  arrival order). `engaged` gives each site's dwell threshold in ms. */
export function aggregateUpserts(rows: EventRow[], engaged: (siteId: string) => number): Q[] {
  const out: Q[] = [];
  for (const g of groupBy(rows, (r) => `${r.site_id}\u0000${r.session_id}`)) out.push(sessionUpsert(g, engaged(g[0].site_id)));
  for (const g of groupBy(rows.filter((r) => r.user_id), (r) => `${r.site_id}\u0000${r.user_id}\u0000${r.visitor_id}`)) out.push(identityUpsert(g));
  for (const g of groupBy(rows, (r) => `${r.site_id}\u0000${r.visitor_id}`)) out.push(profileUpsert(g));
  return out;
}
