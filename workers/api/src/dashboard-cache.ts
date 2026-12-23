/**
 * Short server-side cache for dashboard aggregates (overview / timeseries /
 * breakdown). Keyed by site + query string, never by the caller, and only
 * filled after auth succeeds — so one owner's 403 cannot be served to
 * another, and two owners of the same site see the same aggregates.
 *
 * Realtime stays uncached (ttl 0). Errors are not stored.
 */

export const DASH_CACHE_TTL_MS = 45_000;
export const REALTIME_CACHE_TTL_MS = 0;

const MEM_CAP = 400;
const mem = new Map<string, { exp: number; body: string }>();
const inflight = new Map<string, Promise<string>>();

export type DashboardCacheScope = 'public' | 'owner' | 'api';

/** Separate public vs authenticated kinds so identical query strings cannot collide. */
export function dashboardCacheKind(scope: DashboardCacheScope, resource: string): string {
  return `${scope}:${resource}`;
}

/** Stable cache identity. `fields` keeps only the params that route actually uses. */
export function dashboardQueryKey(search: URLSearchParams | string, fields?: readonly string[]): string {
  const sp = typeof search === 'string' ? new URLSearchParams(search) : new URLSearchParams(search);
  const keys = (fields ? fields.filter((k) => sp.has(k)) : [...new Set(sp.keys())]).slice().sort();
  const out = new URLSearchParams();
  for (const k of keys) {
    for (const v of sp.getAll(k)) out.append(k, v);
  }
  return out.toString();
}

export const PUBLIC_OVERVIEW_FIELDS = ['period'] as const;
export const PUBLIC_TIMESERIES_FIELDS = ['period', 'metric', 'interval'] as const;
export const PUBLIC_BREAKDOWN_FIELDS = ['period', 'dim', 'limit'] as const;
export const PUBLIC_BREAKDOWN_SOURCE_FIELDS = ['period', 'dim', 'limit', 'channel'] as const;
export const OWNER_OVERVIEW_FIELDS = ['period', 'filters'] as const;
export const OWNER_TIMESERIES_FIELDS = ['period', 'metric', 'interval', 'filters'] as const;
export const OWNER_BREAKDOWN_FIELDS = ['period', 'dim', 'limit', 'key', 'filters'] as const;

export function dashboardCacheMemKey(kind: string, siteId: string, params: string): string {
  return `${kind}|${siteId}|${params}`;
}

/** Cache API URL — not a public endpoint; Workers Cache is per-worker. */
export function dashboardCacheUrl(kind: string, siteId: string, params: string): string {
  return `https://dash-cache.pvuv.internal/${encodeURIComponent(kind)}/${encodeURIComponent(siteId)}?${params}`;
}

function remember(key: string, body: string, ttlMs: number): void {
  if (mem.size >= MEM_CAP) {
    const now = Date.now();
    for (const [k, v] of mem) {
      if (v.exp <= now) mem.delete(k);
    }
    if (mem.size >= MEM_CAP) mem.clear();
  }
  mem.set(key, { exp: Date.now() + ttlMs, body });
}

export function peekDashboardCache(kind: string, siteId: string, params: string): string | null {
  const key = dashboardCacheMemKey(kind, siteId, params);
  const hit = mem.get(key);
  if (!hit || hit.exp <= Date.now()) {
    if (hit) mem.delete(key);
    return null;
  }
  return hit.body;
}

/** Test helper: drop isolate-level entries. */
export function clearDashboardCache(): void {
  mem.clear();
  inflight.clear();
}

export async function cachedDashboardJson<T>(
  kind: string,
  siteId: string,
  params: string,
  compute: () => Promise<T>,
  ttlMs = DASH_CACHE_TTL_MS,
): Promise<T> {
  if (ttlMs <= 0) return compute();
  const key = dashboardCacheMemKey(kind, siteId, params);
  const cached = peekDashboardCache(kind, siteId, params);
  if (cached != null) return JSON.parse(cached) as T;

  const pending = inflight.get(key);
  if (pending) return pending.then((body) => JSON.parse(body) as T);

  const work = (async () => {
    try {
      const cacheApi = typeof caches !== 'undefined' ? caches.default : undefined;
      const url = dashboardCacheUrl(kind, siteId, params);
      if (cacheApi) {
        try {
          const match = await cacheApi.match(url);
          if (match && match.ok) {
            const body = await match.text();
            remember(key, body, ttlMs);
            return body;
          }
        } catch {
          /* Cache API is best-effort; fall through to compute. */
        }
      }
      const value = await compute();
      const body = JSON.stringify(value);
      remember(key, body, ttlMs);
      if (cacheApi) {
        try {
          const maxAge = Math.max(1, Math.ceil(ttlMs / 1000));
          await cacheApi.put(url, new Response(body, {
            headers: {
              'content-type': 'application/json',
              'cache-control': `max-age=${maxAge}`,
            },
          }));
        } catch {
          /* ignore put failures */
        }
      }
      return body;
    } finally {
      inflight.delete(key);
    }
  })();
  inflight.set(key, work);
  return work.then((body) => JSON.parse(body) as T);
}
