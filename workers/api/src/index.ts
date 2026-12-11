/**
 * pvuv.ai api worker — api.pvuv.ai (PROJECT_PLAN.md §10, §18.5).
 *
 * M1 endpoints under /v1:
 *   GET /v1/sites/:id/overview?period=30d
 *   GET /v1/sites/:id/timeseries?metric=pv&interval=day&period=30d
 *   GET /v1/sites/:id/breakdown?dim=page|source|utm_campaign|country|device
 *   GET /v1/sites/:id/quality?period=30d
 *   GET /v1/sites/:id/vitals?period=30d
 *   GET /v1/sites/:id/traffic?verdict=bot&min_score=70&limit=50
 *   GET /v1/sites/:id/funnels                       — saved funnels
 *   GET /v1/sites/:id/funnel?funnel_id=…&breakdown=source
 *   GET /v1/sites/:id/funnel_dropoff?funnel_id=…&step=1
 *   GET /v1/sites/:id/visitors?path=/pay&limit=50
 *   GET /v1/sites/:id/visitors/:vid/profile
 *
 * Auth (§10): external systems send `Authorization: Bearer <API_TOKEN>`
 * (server-side token, full read access); owners use the console's signed
 * session cookie and can only read their own sites.
 */

import { parsePeriod, siteTimezone, overview, sitesSummary, realtime, timeseries, breakdown, quality, alerts, anomalies, funnel, funnelDropoff, traffic, visitorsList, visitorProfile, ranking, adguardImpact, edge, vitals, conversionTiming, ApiError, FILTERABLE, type Filter, type FunnelStep } from './queries';
import { verifySession } from './auth';
import { siteDb } from '../../../shared/store';
import { bearerFrom, hashToken, looksLikeApiToken } from '../../../shared/tokens';
import { hmacSign } from '../../../shared/ids';

export interface Env {
  DB: D1Database;
  /** per-site stores (shared/store.ts); optional so an older config still runs */
  SITE_STORE?: DurableObjectNamespace;
  /** Secrets via `wrangler secret put` — never in any file. */
  HMAC_KEY: string;
  API_TOKEN: string;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      return await route(request, env);
    } catch (err) {
      if (err instanceof ApiError) return json({ error: err.message }, err.status);
      console.error('api error', err);
      return json({ error: 'internal error' }, 500);
    }
  },
} satisfies ExportedHandler<Env>;

async function route(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'GET') return json({ error: 'method not allowed' }, 405);

  const url = new URL(request.url);

  // cross-site ranking (§14) — not site-scoped; server-side token only. Placed
  // before the site-scoped matcher since it has no site id in the path.
  if (url.pathname === '/v1/ranking') {
    await authorizeToken(request, env);
    // cross-site: no single site timezone, so resolve the period in UTC
    const period = parsePeriod(url.searchParams.get('period'), 'UTC');
    const limit = parseInt(url.searchParams.get('limit') ?? '100', 10);
    return json(await ranking(env.DB, period, limit));
  }

  // site discovery — every programmatic client (MCP, CLI, integrations) needs
  // this before it can query anything, since site ids aren't guessable.
  if (url.pathname === '/v1/sites') {
    const caller = await resolveCaller(request, env);
    const where: string[] = ["status = 'active'"];
    const binds: unknown[] = [];
    if (caller.ownerId) { where.push('owner_id = ?'); binds.push(caller.ownerId); }
    if (caller.siteId) { where.push('site_id = ?'); binds.push(caller.siteId); }
    const rows = await env.DB.prepare(
      `SELECT site_id, name, allowed_domains, timezone, created_at FROM sites WHERE ${where.join(' AND ')} ORDER BY created_at`,
    ).bind(...binds).all<{ site_id: string; name: string; allowed_domains: string; timezone: string; created_at: number }>();
    return json({
      sites: rows.results.map((r) => {
        let domains: string[] = [];
        try { domains = JSON.parse(r.allowed_domains); } catch { /* stored malformed → report none */ }
        return { site_id: r.site_id, name: r.name, domains, timezone: r.timezone, created_at: r.created_at };
      }),
    });
  }

  // batched per-site totals for a site LIST — one pass over the rollups (and,
  // for the current day, one pass per partition) instead of one whole-period
  // raw scan per site. See sitesSummary.
  if (url.pathname === '/v1/sites/summary') {
    const caller = await resolveCaller(request, env);
    const where: string[] = ["status = 'active'", "name != '__pvuv_selftest'"];
    const binds: unknown[] = [];
    if (caller.ownerId) { where.push('owner_id = ?'); binds.push(caller.ownerId); }
    if (caller.siteId) { where.push('site_id = ?'); binds.push(caller.siteId); }
    const rows = await env.DB.prepare(
      `SELECT site_id, timezone FROM sites WHERE ${where.join(' AND ')}`,
    ).bind(...binds).all<{ site_id: string; timezone: string | null }>();
    return json(await sitesSummary(env.DB, rows.results, url.searchParams.get('period'), (id) => siteDb(env, id)));
  }

  const m = url.pathname.match(/^\/v1\/sites\/([A-Za-z0-9]{4,16})\/([a-z_]+)(?:\/([^/]+)\/([a-z_]+))?$/);
  if (!m) return json({ error: 'not found' }, 404);
  const [, siteId, resource, subId, subResource] = m;

  await authorize(request, env, siteId);
  // D1, or the site's own store once it has been moved there (shared/store.ts)
  const db = await siteDb(env, siteId);

  // period is resolved in the site's own timezone (rollups are keyed on it)
  const period = parsePeriod(url.searchParams.get('period'), await siteTimezone(env.DB, siteId));
  const q = url.searchParams;
  const filters = parseFilters(q.get('filters'));

  if (resource === 'realtime') return json(await realtime(db, siteId, Date.now()));
  if (resource === 'overview') return json(await overview(db, siteId, period, filters));
  if (resource === 'timeseries') {
    return json(await timeseries(db, siteId, q.get('metric') ?? 'pv', period, q.get('interval') ?? 'day', filters));
  }
  if (resource === 'breakdown') {
    return json(await breakdown(db, siteId, q.get('dim') ?? 'page', period, parseInt(q.get('limit') ?? '20', 10), q.get('key'), filters));
  }
  if (resource === 'quality') return json(await quality(db, siteId, period, filters));
  if (resource === 'vitals') return json(await vitals(db, siteId, period, filters));
  if (resource === 'ctit') return json(await conversionTiming(db, siteId, period));
  if (resource === 'adguard') return json(await adguardImpact(db, siteId, period));
  if (resource === 'edge') return json(await edge(db, siteId, period));
  if (resource === 'alerts') return json(await alerts(db, siteId, period, filters));
  if (resource === 'anomalies') return json(await anomalies(db, siteId));
  // funnel: ad-hoc `steps`, or a saved funnel by `funnel_id` (so an agent can
  // ask about "the checkout funnel" without being told its steps)
  if (resource === 'funnels') {
    const rows = await env.DB.prepare(
      'SELECT funnel_id, name, steps, created_at, updated_at FROM funnels WHERE site_id = ? ORDER BY created_at',
    ).bind(siteId).all<{ funnel_id: string; name: string; steps: string; created_at: number; updated_at: number }>();
    return json({ funnels: rows.results.map((r) => ({ ...r, steps: parseFunnelSteps(r.steps) })) });
  }
  if (resource === 'funnel' || resource === 'funnel_dropoff') {
    let fsteps = parseFunnelSteps(q.get('steps'));
    const fid = q.get('funnel_id');
    if (fid) {
      const row = await env.DB.prepare('SELECT steps FROM funnels WHERE site_id = ? AND funnel_id = ?')
        .bind(siteId, fid).first<{ steps: string }>();
      if (!row) throw new ApiError(404, 'no such funnel');
      fsteps = parseFunnelSteps(row.steps);
    }
    if (resource === 'funnel_dropoff') {
      return json(await funnelDropoff(db, siteId, period, fsteps, parseInt(q.get('step') ?? '0', 10), filters,
        parseInt(q.get('limit') ?? '50', 10)));
    }
    return json(await funnel(db, siteId, period, fsteps, filters, { breakdown: q.get('breakdown') }));
  }
  if (resource === 'traffic') {
    return json(await traffic(db, siteId, period, {
      verdict: q.get('verdict'),
      minScore: q.has('min_score') ? parseInt(q.get('min_score')!, 10) : undefined,
      limit: parseInt(q.get('limit') ?? '50', 10),
    }, filters));
  }
  if (resource === 'visitors' && !subId) {
    return json(await visitorsList(db, siteId, period, {
      path: q.get('path'),
      verdict: q.get('verdict'),
      limit: parseInt(q.get('limit') ?? '50', 10),
    }));
  }
  if (resource === 'visitors' && subId && subResource === 'profile') {
    return json(await visitorProfile(db, siteId, subId, period));
  }

  return json({ error: 'not found' }, 404);
}

// ---------------------------------------------------------------------------
// auth
// ---------------------------------------------------------------------------

/** Require the server-side API token (external ranking / AI systems, §10, §14).
 *  Owner sessions are per-site and can't authorize a cross-site query. */
async function authorizeToken(request: Request, env: Env): Promise<void> {
  const token = bearerFrom(request);
  if (token && env.API_TOKEN) {
    const [a, b] = await Promise.all([hmacSign(env.HMAC_KEY, token), hmacSign(env.HMAC_KEY, env.API_TOKEN)]);
    if (a === b) return;
  }
  throw new ApiError(401, 'auth required');
}

/** Look up a personal API token (§10) by its stored HMAC. Returns the owner and
 *  the token's site restriction, or null when it is unknown or revoked.
 *  `last_used_at` is refreshed opportunistically so an owner can spot tokens
 *  that are no longer in use; a failed refresh never fails the request. */
async function resolveApiToken(env: Env, plaintext: string): Promise<{ owner_id: string; site_id: string | null } | null> {
  const hash = await hashToken(env.HMAC_KEY, plaintext);
  const row = await env.DB
    .prepare('SELECT token_id, owner_id, site_id, revoked_at FROM api_tokens WHERE token_hash = ?')
    .bind(hash).first<{ token_id: string; owner_id: string; site_id: string | null; revoked_at: number | null }>();
  if (!row || row.revoked_at) return null;
  try {
    await env.DB.prepare('UPDATE api_tokens SET last_used_at = ? WHERE token_id = ?').bind(Date.now(), row.token_id).run();
  } catch { /* telemetry only */ }
  return { owner_id: row.owner_id, site_id: row.site_id };
}

async function authorize(request: Request, env: Env, siteId: string): Promise<void> {
  const token = bearerFrom(request);
  if (token) {
    // personal API token (§10): scoped to its owner's sites, individually
    // revocable. Checked first — it is the credential MCP/CLI clients use.
    if (looksLikeApiToken(token)) {
      const t = await resolveApiToken(env, token);
      if (!t) throw new ApiError(401, 'bad token');
      if (t.site_id && t.site_id !== siteId) throw new ApiError(403, 'token not valid for this site');
      await requireOwner(env, siteId, t.owner_id);
      return;
    }
    // legacy deployment-wide server token (external ranking / AI systems, §14)
    if (env.API_TOKEN) {
      const [a, b] = await Promise.all([hmacSign(env.HMAC_KEY, token), hmacSign(env.HMAC_KEY, env.API_TOKEN)]);
      if (a === b) return;
    }
    throw new ApiError(401, 'bad token');
  }

  // console owner session
  const user = await verifySession(env.HMAC_KEY, request.headers.get('cookie'));
  if (!user) throw new ApiError(401, 'auth required');
  await requireOwner(env, siteId, user);
}

/** Identify the caller for non-site-scoped routes. `ownerId` null means the
 *  deployment-wide server token (sees everything); `siteId` non-null means a
 *  personal token that was restricted to a single site. */
async function resolveCaller(request: Request, env: Env): Promise<{ ownerId: string | null; siteId: string | null }> {
  const token = bearerFrom(request);
  if (token) {
    if (looksLikeApiToken(token)) {
      const t = await resolveApiToken(env, token);
      if (!t) throw new ApiError(401, 'bad token');
      return { ownerId: t.owner_id, siteId: t.site_id };
    }
    if (env.API_TOKEN) {
      const [a, b] = await Promise.all([hmacSign(env.HMAC_KEY, token), hmacSign(env.HMAC_KEY, env.API_TOKEN)]);
      if (a === b) return { ownerId: null, siteId: null };
    }
    throw new ApiError(401, 'bad token');
  }
  const user = await verifySession(env.HMAC_KEY, request.headers.get('cookie'));
  if (!user) throw new ApiError(401, 'auth required');
  return { ownerId: user, siteId: null };
}

async function requireOwner(env: Env, siteId: string, ownerId: string): Promise<void> {
  const site = await env.DB.prepare('SELECT owner_id FROM sites WHERE site_id = ?').bind(siteId).first<{ owner_id: string }>();
  if (!site || site.owner_id !== ownerId) throw new ApiError(403, 'not your site');
}

/** Parse the `filters` query param: a JSON array of {dim,value}, capped and
 *  validated against the filterable-dim allowlist. Malformed → no filters. */
function parseFilters(raw: string | null): Filter[] {
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    return arr
      .filter((f) => f && typeof f.dim === 'string' && typeof f.value === 'string' && FILTERABLE.has(f.dim))
      .slice(0, 8)
      .map((f) => {
        const values = Array.isArray(f.values)
          ? f.values.filter((v: unknown) => typeof v === 'string').slice(0, 20) as string[] : [];
        return values.length ? { dim: f.dim, value: f.value, values } : { dim: f.dim, value: f.value };
      });
  } catch { return []; }
}

/** Parse the funnel `steps` param: JSON [{type,value}], capped and validated. */
function parseFunnelSteps(raw: string | null): FunnelStep[] {
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    return arr
      .filter((s) => s && (s.type === 'page' || s.type === 'event') && typeof s.value === 'string')
      .slice(0, 8)
      .map((s) => ({ type: s.type, value: s.value }));
  } catch { return []; }
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}
