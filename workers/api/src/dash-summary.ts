/**
 * Hourly dashboard summaries. Unfiltered overview / timeseries / breakdown
 * read dash_* instead of scanning raw events. Refresh is the hourly cron.
 *
 * Metric definitions match deployed 4689980: ordinary non-bot events, visit
 * first/last from those events, entry/exit from first/last pageview, period
 * UV as COUNT DISTINCT visitor_id (never SUM of hourly UVs).
 *
 * Freshness: cron runs at minute 5 of every hour (`5 * * * *`) and rebuilds
 * the previous + current local hour (plus a one-time backfill of the last
 * 25 hours so period=24h is covered). Numbers can lag up to ~65 minutes
 * (the gap from :05 until the next run, plus the in-progress hour).
 */

import { monthSuffix, eventsTableName, RESERVED_EVENTS_SQL } from '../../../shared/events';
import { localYMD, localMidnightUtc, tzOffsetMs, addDays } from '../../../shared/tz';
import { visitEventPredicate } from './dashboard-opt';
import type { Period } from './queries';
import type { ReportBucket, ReportRow } from './plausible-report';

export const HOUR_MS = 3_600_000;
/** Hours kept filled so period=24h plus the current partial hour are covered. */
export const COVER_HOURS = 25;
/** Same settle window as the daily rollup: still rewrite yesterday early morning. */
const SETTLE_HOURS = 2;

const ELIGIBLE = visitEventPredicate('t');
const CONVERSION = `t.event NOT IN (${RESERVED_EVENTS_SQL},'engagement')`;
const ENGAGEMENT = "('page_leave','page_pulse','engagement')";

export function localHourStart(ts: number, tz: string): number {
  const offset = tzOffsetMs(ts, tz);
  return Math.floor((ts + offset) / HOUR_MS) * HOUR_MS - offset;
}

function hourExpr(alias = 't'): string {
  return `(CAST((${alias}.ts + ?)/${HOUR_MS} AS INTEGER)*${HOUR_MS} - ?)`;
}

function hourBinds(offset: number): number[] {
  return [offset, offset];
}

function siteTsFrom(table: string): string {
  return `FROM ${table} t INDEXED BY idx_ev${table.slice(7)}_site_ts`;
}

function sessionFrom(table: string): string {
  return `FROM c CROSS JOIN ${table} t INDEXED BY idx_ev${table.slice(7)}_session
       ON t.session_id=c.session_id AND t.site_id=c.site_id`;
}

function tablesForSpan(startTs: number, endTs: number, existing: Set<string>): string[] {
  const months = new Set([monthSuffix(startTs), monthSuffix(endTs - 1)]);
  return [...months].map(eventsTableName).filter((t) => existing.has(t));
}

async function existingEventTables(db: D1Database): Promise<Set<string>> {
  const rows = await db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name GLOB 'events_[0-9][0-9][0-9][0-9][0-9][0-9]'")
    .all<{ name: string }>();
  return new Set(rows.results.map((r) => r.name));
}

async function dashTablesReady(db: D1Database): Promise<boolean> {
  const row = await db.prepare(
    "SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='dash_site_hour'",
  ).first<{ ok: number }>();
  return !!row;
}

export function completeHours(startTs: number, stop: number, tz: string): number[] {
  const hours: number[] = [];
  let h = localHourStart(startTs, tz);
  if (h < startTs) h += HOUR_MS;
  while (h + HOUR_MS <= stop) {
    hours.push(h);
    h += HOUR_MS;
  }
  return hours;
}

/** Local hour that contains `stop-1` when that hour is not fully inside [start, stop). */
export function partialHours(startTs: number, stop: number, tz: string): { leading: { start: number; end: number } | null; trailing: { start: number; end: number } | null } {
  const first = localHourStart(startTs, tz);
  const last = localHourStart(stop - 1, tz);
  const leading = first < startTs ? { start: startTs, end: Math.min(first + HOUR_MS, stop) } : null;
  const trailing = last + HOUR_MS > stop && last >= startTs ? { start: Math.max(last, startTs), end: stop } : null;
  return { leading, trailing };
}

function eventUnion(
  tables: string[],
  cols: string,
  extraWhere = '',
): { sql: string; perTableBinds: number } {
  const where = `t.site_id=? AND t.ts>=? AND t.ts<?${extraWhere ? ` AND ${extraWhere}` : ''}`;
  const parts = tables.map((t) => `SELECT ${cols} ${siteTsFrom(t)} WHERE ${where}`);
  return { sql: parts.join(' UNION ALL '), perTableBinds: 3 };
}

type DimSpec = {
  dim: string;
  keySql: string;
  extraWhere?: string;
  pvSql?: string;
};

const EVENT_DIMS: DimSpec[] = [
  { dim: 'page', keySql: 't.path' },
  { dim: 'browser', keySql: "COALESCE(t.browser,'(unknown)')" },
  { dim: 'os', keySql: "COALESCE(t.os,'(unknown)')" },
  { dim: 'region', keySql: "COALESCE(t.region,'(unknown)')" },
  { dim: 'city', keySql: "COALESCE(t.city,'(unknown)')" },
  { dim: 'utm_source', keySql: "COALESCE(t.utm_source,'(unknown)')" },
  { dim: 'utm_term', keySql: "COALESCE(t.utm_term,'(unknown)')" },
  { dim: 'utm_content', keySql: "COALESCE(t.utm_content,'(unknown)')" },
  { dim: 'ft_source', keySql: 't.ft_source' },
  { dim: 'ft_medium', keySql: 't.ft_medium' },
  { dim: 'ft_campaign', keySql: 't.ft_campaign' },
  {
    dim: 'goal',
    keySql: 't.event',
    extraWhere: CONVERSION,
    pvSql: 'COUNT(*)',
  },
];

const SESSION_DIMS: DimSpec[] = [
  { dim: 'source', keySql: "COALESCE(t.source,'(direct)')" },
  { dim: 'channel', keySql: "COALESCE(t.channel,'(unknown)')" },
  { dim: 'referrer', keySql: "COALESCE(NULLIF(t.referrer,''),'(none)')" },
  { dim: 'utm_campaign', keySql: 't.campaign' },
  { dim: 'utm_medium', keySql: 't.medium' },
  { dim: 'country', keySql: "COALESCE(t.country,'(unknown)')" },
  { dim: 'device', keySql: "COALESCE(t.device_type,'(unknown)')" },
];

const ENTRY_DIMS: DimSpec[] = [
  { dim: 'entry_page', keySql: 't.entry' },
  { dim: 'exit_page', keySql: 't.exit' },
];

export function rebuildRange(now: number, tz: string, meta: { filled_from: number; filled_to: number } | null): { from: number; to: number } {
  const current = localHourStart(now, tz);
  const prev = current - HOUR_MS;
  const coverFrom = localHourStart(now - COVER_HOURS * HOUR_MS, tz);
  let from = prev;
  if (!meta || meta.filled_from > coverFrom) from = coverFrom;
  try {
    const hour = Number(new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hour: '2-digit', hourCycle: 'h23',
    }).format(new Date(now)));
    if (hour <= SETTLE_HOURS) {
      const t = localYMD(now, tz);
      const y = addDays(t.y, t.m0, t.d, -1);
      from = Math.min(from, localMidnightUtc(tz, y.y, y.m0, y.d));
    }
  } catch { /* unknown tz → skip yesterday settle */ }
  return { from, to: now + 1 };
}

async function run(db: D1Database, sql: string, binds: unknown[]): Promise<void> {
  await db.prepare(sql).bind(...binds).run();
}

async function refreshHours(
  db: D1Database, siteId: string, tz: string, from: number, to: number, tables: string[], now: number,
): Promise<void> {
  if (!tables.length || to <= from) return;
  const offset = tzOffsetMs(from, tz);
  const hourLo = localHourStart(from, tz);
  const hourHi = localHourStart(to - 1, tz);
  const h = hourExpr('t');
  const hb = hourBinds(offset);
  const rangeBinds = tables.flatMap(() => [siteId, from, to]);
  const eligibleScan = eventUnion(tables, `t.site_id, t.visitor_id, t.session_id, t.ts, t.event, t.path, t.verdict,
      t.duration_ms, t.scroll_depth, t.browser, t.os, t.region, t.city,
      t.utm_source, t.utm_term, t.utm_content, t.ft_source, t.ft_medium, t.ft_campaign,
      t.revenue_usd, t.revenue, t.currency`);

  await run(db, `DELETE FROM dash_site_hour WHERE site_id=? AND hour_ts>=? AND hour_ts<=?`, [siteId, hourLo, hourHi]);
  await run(db, `DELETE FROM dash_uv_hour WHERE site_id=? AND hour_ts>=? AND hour_ts<=?`, [siteId, hourLo, hourHi]);
  await run(db, `DELETE FROM dash_dim_hour WHERE site_id=? AND hour_ts>=? AND hour_ts<=?`, [siteId, hourLo, hourHi]);
  await run(db, `DELETE FROM dash_dim_uv WHERE site_id=? AND hour_ts>=? AND hour_ts<=?`, [siteId, hourLo, hourHi]);
  await run(db, `DELETE FROM dash_engage_hour WHERE site_id=? AND hour_ts>=? AND hour_ts<=?`, [siteId, hourLo, hourHi]);

  await run(db, `
    INSERT INTO dash_site_hour (
      site_id, hour_ts, pageviews, events, conversions, revenue_usd,
      clean, suspect, bot, crawler, dwell_ms, dwell_sessions, scroll_sum, scroll_n, updated_at
    )
    SELECT site_id, ${h},
      COALESCE(SUM(CASE WHEN ${ELIGIBLE} AND t.event='pageview' THEN 1 ELSE 0 END),0),
      COALESCE(SUM(CASE WHEN ${ELIGIBLE} THEN 1 ELSE 0 END),0),
      COALESCE(SUM(CASE WHEN ${ELIGIBLE} AND ${CONVERSION} THEN 1 ELSE 0 END),0),
      SUM(CASE WHEN ${ELIGIBLE} THEN t.revenue_usd ELSE 0 END),
      COALESCE(SUM(CASE WHEN ${ELIGIBLE} AND t.event='pageview' AND t.verdict='clean' THEN 1 ELSE 0 END),0),
      COALESCE(SUM(CASE WHEN ${ELIGIBLE} AND t.event='pageview' AND t.verdict='suspect' THEN 1 ELSE 0 END),0),
      COALESCE(SUM(CASE WHEN t.event='pageview' AND t.verdict='bot' THEN 1 ELSE 0 END),0),
      COALESCE(SUM(CASE WHEN t.event='pageview' AND t.verdict='crawler' THEN 1 ELSE 0 END),0),
      COALESCE(SUM(CASE WHEN t.event IN ${ENGAGEMENT} AND t.verdict NOT IN ('bot','crawler') THEN COALESCE(t.duration_ms,0) ELSE 0 END),0),
      COUNT(DISTINCT CASE WHEN t.event IN ${ENGAGEMENT} AND t.verdict NOT IN ('bot','crawler')
        AND (t.duration_ms IS NOT NULL OR t.scroll_depth IS NOT NULL) THEN t.session_id END),
      COALESCE(SUM(CASE WHEN t.event IN ${ENGAGEMENT} AND t.verdict NOT IN ('bot','crawler') THEN COALESCE(t.scroll_depth,0) ELSE 0 END),0),
      COALESCE(SUM(CASE WHEN t.event IN ${ENGAGEMENT} AND t.verdict NOT IN ('bot','crawler') AND t.scroll_depth IS NOT NULL THEN 1 ELSE 0 END),0),
      ?
    FROM (${eligibleScan.sql}) t
    GROUP BY site_id, ${h}
  `, [...hb, now, ...rangeBinds, ...hb]);

  await run(db, `
    INSERT OR IGNORE INTO dash_uv_hour (site_id, hour_ts, visitor_id)
    SELECT DISTINCT t.site_id, ${h}, t.visitor_id
    FROM (${eligibleScan.sql}) t
    WHERE ${ELIGIBLE} AND t.visitor_id IS NOT NULL AND t.visitor_id<>''
  `, [...hb, ...rangeBinds]);

  await run(db, `
    INSERT INTO dash_engage_hour (site_id, hour_ts, session_id, dwell_ms, scroll_max)
    SELECT t.site_id, ${h}, t.session_id,
      COALESCE(SUM(t.duration_ms),0), MAX(t.scroll_depth)
    FROM (${eligibleScan.sql}) t
    WHERE t.event IN ${ENGAGEMENT} AND t.verdict NOT IN ('bot','crawler')
      AND (t.duration_ms IS NOT NULL OR t.scroll_depth IS NOT NULL)
    GROUP BY t.site_id, ${h}, t.session_id
  `, [...hb, ...rangeBinds, ...hb]);

  const pv = (spec: DimSpec) => spec.pvSql ?? "SUM(t.event='pageview')";
  const keyOk = (keySql: string) => `${keySql} IS NOT NULL AND ${keySql}<>''`;

  for (const spec of EVENT_DIMS) {
    const extra = spec.extraWhere ? `AND ${spec.extraWhere}` : '';
    await run(db, `
      INSERT INTO dash_dim_hour (site_id, hour_ts, dim, key, pageviews, events, conversions, revenue, revenue_usd, currency, sales, pv_clean)
      SELECT t.site_id, ${h}, ?, ${spec.keySql},
        COALESCE(${pv(spec)},0), COUNT(*),
        COALESCE(SUM(${CONVERSION}),0),
        SUM(t.revenue), SUM(t.revenue_usd),
        CASE WHEN COUNT(DISTINCT CASE WHEN t.revenue IS NOT NULL THEN UPPER(COALESCE(t.currency,'USD')) END)=1
          THEN MAX(CASE WHEN t.revenue IS NOT NULL THEN UPPER(COALESCE(t.currency,'USD')) END) END,
        COUNT(t.revenue),
        COALESCE(SUM(t.verdict NOT IN ('bot','crawler') AND ${spec.dim === 'goal' ? '1' : "t.event='pageview'"}),0)
      FROM (${eligibleScan.sql}) t
      WHERE ${ELIGIBLE} ${extra} AND ${keyOk(spec.keySql)}
      GROUP BY t.site_id, ${h}, ${spec.keySql}
    `, [...hb, spec.dim, ...rangeBinds, ...hb]);
    await run(db, `
      INSERT OR IGNORE INTO dash_dim_uv (site_id, hour_ts, dim, key, visitor_id)
      SELECT DISTINCT t.site_id, ${h}, ?, ${spec.keySql}, t.visitor_id
      FROM (${eligibleScan.sql}) t
      WHERE ${ELIGIBLE} ${extra} AND ${keyOk(spec.keySql)} AND t.visitor_id IS NOT NULL AND t.visitor_id<>''
    `, [...hb, spec.dim, ...rangeBinds]);
  }

  const sessionScan = tables.map((table) => `
    SELECT t.site_id, t.visitor_id, t.session_id, t.ts, t.event, t.verdict, t.revenue, t.revenue_usd, t.currency,
           s.source, s.country, s.device_type, s.channel, s.campaign, s.medium, s.referrer
    ${siteTsFrom(table)}
    JOIN sessions s ON s.site_id=t.site_id AND s.session_id=t.session_id
    WHERE t.site_id=? AND t.ts>=? AND t.ts<? AND ${ELIGIBLE}`).join(' UNION ALL ');

  for (const spec of SESSION_DIMS) {
    await run(db, `
      INSERT INTO dash_dim_hour (site_id, hour_ts, dim, key, pageviews, events, conversions, revenue, revenue_usd, currency, sales, pv_clean)
      SELECT t.site_id, ${h}, ?, ${spec.keySql},
        COALESCE(SUM(t.event='pageview'),0), COUNT(*),
        COALESCE(SUM(${CONVERSION}),0),
        SUM(t.revenue), SUM(t.revenue_usd),
        CASE WHEN COUNT(DISTINCT CASE WHEN t.revenue IS NOT NULL THEN UPPER(COALESCE(t.currency,'USD')) END)=1
          THEN MAX(CASE WHEN t.revenue IS NOT NULL THEN UPPER(COALESCE(t.currency,'USD')) END) END,
        COUNT(t.revenue),
        COALESCE(SUM(t.verdict NOT IN ('bot','crawler') AND t.event='pageview'),0)
      FROM (${sessionScan}) t
      WHERE ${keyOk(spec.keySql)}
      GROUP BY t.site_id, ${h}, ${spec.keySql}
    `, [...hb, spec.dim, ...rangeBinds, ...hb]);
    await run(db, `
      INSERT OR IGNORE INTO dash_dim_uv (site_id, hour_ts, dim, key, visitor_id)
      SELECT DISTINCT t.site_id, ${h}, ?, ${spec.keySql}, t.visitor_id
      FROM (${sessionScan}) t
      WHERE ${keyOk(spec.keySql)} AND t.visitor_id IS NOT NULL AND t.visitor_id<>''
    `, [...hb, spec.dim, ...rangeBinds]);
  }
}

async function refreshVisits(
  db: D1Database, siteId: string, from: number, to: number, tables: string[],
): Promise<void> {
  if (!tables.length) return;
  const hist = tables.map((table) => `
    SELECT t.id, t.ts, t.event, t.path, t.verdict, t.session_id,
           c.visitor_id, c.source, c.country, c.device_type, c.channel, c.campaign, c.medium, c.referrer,
           c.started_at, c.last_pageview_at, c.is_bounce
    ${sessionFrom(table)}
    WHERE t.ts>=c.started_at AND t.ts<=?`).join(' UNION ALL ');

  await run(db, `
    DELETE FROM dash_visit WHERE site_id=? AND session_id IN (
      SELECT session_id FROM sessions WHERE site_id=? AND last_active_at>=? AND started_at<?
    )
  `, [siteId, siteId, from, to]);

  await run(db, `
    WITH c AS MATERIALIZED (
      SELECT * FROM sessions WHERE site_id=? AND last_active_at>=? AND started_at<?
    ), hist AS (
      ${hist}
    )
    INSERT INTO dash_visit (
      site_id, session_id, visit_no, first, last, pv, entry, exit, visitor_id,
      source, country, device, channel, campaign, medium, referrer,
      metric_start, metric_duration, metric_bounce
    )
    SELECT ?, e.session_id, 0, MIN(e.ts), MAX(e.ts),
      SUM(e.event='pageview'),
      SUBSTR(MIN(printf('%016d%016d',e.ts,e.id)||e.path) FILTER (WHERE e.event='pageview'),33),
      SUBSTR(MAX(printf('%016d%016d',e.ts,e.id)||e.path) FILTER (WHERE e.event='pageview'),33),
      MAX(e.visitor_id), MAX(e.source), MAX(e.country), MAX(e.device_type), MAX(e.channel),
      MAX(e.campaign), MAX(e.medium), MAX(e.referrer),
      MAX(e.started_at),
      CASE WHEN MAX(e.last_pageview_at) IS NOT NULL THEN MAX(e.last_pageview_at) - MAX(e.started_at) END,
      MAX(COALESCE(e.is_bounce,0)=1)
    FROM hist e
    WHERE ${visitEventPredicate('e')}
    GROUP BY e.session_id
  `, [siteId, from, to, ...tables.map(() => to), siteId]);
}

async function refreshEntryDims(
  db: D1Database, siteId: string, tz: string, from: number, to: number, tables: string[],
): Promise<void> {
  if (!tables.length) return;
  const offset = tzOffsetMs(from, tz);
  const h = hourExpr('t');
  const hb = hourBinds(offset);
  const rangeBinds = tables.flatMap(() => [siteId, from, to]);
  const scan = tables.map((table) => `
    SELECT t.site_id, t.visitor_id, t.session_id, t.ts, t.event, t.verdict, t.revenue, t.revenue_usd, t.currency,
           v.entry, v.exit
    ${siteTsFrom(table)}
    JOIN dash_visit v ON v.site_id=t.site_id AND v.session_id=t.session_id AND v.visit_no=0
    WHERE t.site_id=? AND t.ts>=? AND t.ts<? AND ${ELIGIBLE}`).join(' UNION ALL ');

  for (const spec of ENTRY_DIMS) {
    await run(db, `
      INSERT INTO dash_dim_hour (site_id, hour_ts, dim, key, pageviews, events, conversions, revenue, revenue_usd, currency, sales, pv_clean)
      SELECT t.site_id, ${h}, ?, ${spec.keySql},
        COALESCE(SUM(t.event='pageview'),0), COUNT(*),
        COALESCE(SUM(${CONVERSION}),0),
        SUM(t.revenue), SUM(t.revenue_usd),
        CASE WHEN COUNT(DISTINCT CASE WHEN t.revenue IS NOT NULL THEN UPPER(COALESCE(t.currency,'USD')) END)=1
          THEN MAX(CASE WHEN t.revenue IS NOT NULL THEN UPPER(COALESCE(t.currency,'USD')) END) END,
        COUNT(t.revenue),
        COALESCE(SUM(t.verdict NOT IN ('bot','crawler') AND t.event='pageview'),0)
      FROM (${scan}) t
      WHERE ${spec.keySql} IS NOT NULL AND ${spec.keySql}<>''
      GROUP BY t.site_id, ${h}, ${spec.keySql}
    `, [...hb, spec.dim, ...rangeBinds, ...hb]);
    await run(db, `
      INSERT OR IGNORE INTO dash_dim_uv (site_id, hour_ts, dim, key, visitor_id)
      SELECT DISTINCT t.site_id, ${h}, ?, ${spec.keySql}, t.visitor_id
      FROM (${scan}) t
      WHERE ${spec.keySql} IS NOT NULL AND ${spec.keySql}<>'' AND t.visitor_id IS NOT NULL AND t.visitor_id<>''
    `, [...hb, spec.dim, ...rangeBinds]);
  }
}

export async function refreshSiteDashSummary(
  db: D1Database, siteId: string, tz: string, now: number, existing?: Set<string>,
): Promise<{ from: number; to: number } | null> {
  if (!await dashTablesReady(db)) return null;
  const tablesSet = existing ?? await existingEventTables(db);
  const meta = await db.prepare(
    'SELECT filled_from, filled_to FROM dash_summary_meta WHERE site_id=?',
  ).bind(siteId).first<{ filled_from: number; filled_to: number }>();
  const range = rebuildRange(now, tz, meta);
  const tables = tablesForSpan(range.from, range.to, tablesSet);
  await refreshHours(db, siteId, tz, range.from, range.to, tables, now);
  await refreshVisits(db, siteId, range.from, range.to, tables);
  await refreshEntryDims(db, siteId, tz, range.from, range.to, tables);
  const filledFrom = Math.min(meta?.filled_from ?? range.from, range.from);
  const filledTo = localHourStart(range.to - 1, tz);
  await run(db, `
    INSERT INTO dash_summary_meta (site_id, filled_from, filled_to, updated_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(site_id) DO UPDATE SET filled_from=excluded.filled_from, filled_to=excluded.filled_to, updated_at=excluded.updated_at
  `, [siteId, filledFrom, filledTo, now]);
  return range;
}

export async function refreshAllDashSummaries(
  db: D1Database,
  sites: { site_id: string; timezone: string }[],
  now: number,
  existing: Set<string>,
): Promise<void> {
  if (!await dashTablesReady(db)) {
    console.log('dash-summary: tables missing (migration 0024 not applied); skip');
    return;
  }
  for (const site of sites) {
    try {
      await refreshSiteDashSummary(db, site.site_id, site.timezone || 'UTC', now, existing);
    } catch (err) {
      console.error('dash-summary failed', site.site_id, err);
    }
  }
}

export async function summaryCoverageOk(
  db: D1Database, siteId: string, period: Period,
): Promise<boolean> {
  if (!await dashTablesReady(db)) return false;
  const stop = Math.min(period.endTs, period.now + 1);
  if (stop <= period.startTs) return false;
  const meta = await db.prepare(
    'SELECT filled_from, filled_to FROM dash_summary_meta WHERE site_id=?',
  ).bind(siteId).first<{ filled_from: number; filled_to: number }>();
  if (!meta) return false;
  const hours = completeHours(period.startTs, stop, period.tz);
  const partial = partialHours(period.startTs, stop, period.tz);
  const needFrom = hours[0] ?? partial.leading?.start ?? period.startTs;
  const needTo = localHourStart(stop - 1, period.tz);
  const fromHour = localHourStart(needFrom, period.tz);
  return meta.filled_from <= fromHour && meta.filled_to >= needTo;
}

function minuteBuckets(buckets: ReportBucket[]): boolean {
  return buckets.some((b) => b.end - b.start > 0 && b.end - b.start <= 120_000);
}

function emptyRow(slot: number): ReportRow {
  return {
    slot, visits: 0, visitors: 0, pageviews: 0, events: 0,
    bounce_rate: null, single_page_rate: null, visit_duration_ms: null, views_per_visit: null,
    time_on_page: null, scroll_depth: null, clean: 0, suspect: 0, bot: 0, crawler: 0,
    avg_duration_ms: null, conversions: 0, revenue: 0, converted_visitors: 0,
    eligible_visitors: 0, revenue_events: 0, total_revenue: null,
  };
}

type HourAgg = {
  hour_ts: number; pageviews: number; events: number; conversions: number;
  revenue_usd: number | null; clean: number; suspect: number; bot: number; crawler: number;
};

async function liveEdgeStats(
  db: D1Database, siteId: string, start: number, end: number, existing: Set<string>,
): Promise<{ visitor_ids: string[]; pageviews: number; events: number; conversions: number; clean: number; suspect: number; bot: number; crawler: number; revenue: number }> {
  const empty = { visitor_ids: [] as string[], pageviews: 0, events: 0, conversions: 0, clean: 0, suspect: 0, bot: 0, crawler: 0, revenue: 0 };
  if (end <= start) return empty;
  const tables = tablesForSpan(start, end, existing);
  if (!tables.length) return empty;
  const u = eventUnion(tables, `t.visitor_id, t.event, t.verdict, t.revenue_usd`);
  const row = await db.prepare(`
    SELECT COUNT(DISTINCT CASE WHEN ${ELIGIBLE} THEN t.visitor_id END) AS visitors,
      COALESCE(SUM(CASE WHEN ${ELIGIBLE} AND t.event='pageview' THEN 1 ELSE 0 END),0) AS pageviews,
      COALESCE(SUM(CASE WHEN ${ELIGIBLE} THEN 1 ELSE 0 END),0) AS events,
      COALESCE(SUM(CASE WHEN ${ELIGIBLE} AND ${CONVERSION} THEN 1 ELSE 0 END),0) AS conversions,
      COALESCE(SUM(CASE WHEN ${ELIGIBLE} AND t.event='pageview' AND t.verdict='clean' THEN 1 ELSE 0 END),0) AS clean,
      COALESCE(SUM(CASE WHEN ${ELIGIBLE} AND t.event='pageview' AND t.verdict='suspect' THEN 1 ELSE 0 END),0) AS suspect,
      COALESCE(SUM(CASE WHEN t.event='pageview' AND t.verdict='bot' THEN 1 ELSE 0 END),0) AS bot,
      COALESCE(SUM(CASE WHEN t.event='pageview' AND t.verdict='crawler' THEN 1 ELSE 0 END),0) AS crawler,
      SUM(CASE WHEN ${ELIGIBLE} THEN t.revenue_usd ELSE 0 END) AS revenue
    FROM (${u.sql}) t
  `).bind(...tables.flatMap(() => [siteId, start, end])).first<{
    visitors: number; pageviews: number; events: number; conversions: number;
    clean: number; suspect: number; bot: number; crawler: number; revenue: number | null;
  }>();
  const ids = await db.prepare(`
    SELECT DISTINCT t.visitor_id AS visitor_id FROM (${u.sql}) t
    WHERE ${ELIGIBLE} AND t.visitor_id IS NOT NULL AND t.visitor_id<>''
  `).bind(...tables.flatMap(() => [siteId, start, end])).all<{ visitor_id: string }>();
  return {
    visitor_ids: ids.results.map((r) => r.visitor_id),
    pageviews: row?.pageviews ?? 0,
    events: row?.events ?? 0,
    conversions: row?.conversions ?? 0,
    clean: row?.clean ?? 0,
    suspect: row?.suspect ?? 0,
    bot: row?.bot ?? 0,
    crawler: row?.crawler ?? 0,
    revenue: row?.revenue ?? 0,
  };
}

export async function metricsFromSummary(
  db: D1Database, siteId: string, period: Period, buckets: ReportBucket[],
): Promise<ReportRow[] | null> {
  if (!buckets.length || minuteBuckets(buckets)) return null;
  if (!await summaryCoverageOk(db, siteId, period)) return null;
  const stop = Math.min(period.endTs, period.now + 1);
  const tz = period.tz;
  const hours = completeHours(period.startTs, stop, tz);
  const edges = period.subDay ? partialHours(period.startTs, stop, tz) : { leading: null, trailing: null };
  // Calendar periods include the current partial hour from the last cron write.
  const current = localHourStart(stop - 1, tz);
  const summaryHours = period.subDay ? hours : [...hours, ...(hours.includes(current) ? [] : [current])].filter((h) => h >= localHourStart(period.startTs, tz) && h <= current);
  const hourLo = Math.min(...summaryHours, hours[0] ?? current);
  const hourHi = Math.max(...summaryHours, current);

  const aggs = await db.prepare(`
    SELECT hour_ts, pageviews, events, conversions, revenue_usd, clean, suspect, bot, crawler
    FROM dash_site_hour WHERE site_id=? AND hour_ts>=? AND hour_ts<=?
  `).bind(siteId, hourLo, hourHi).all<HourAgg>();
  const byHour = new Map(aggs.results.map((r) => [r.hour_ts, r]));

  const existing = await existingEventTables(db);
  const lead = edges.leading ? await liveEdgeStats(db, siteId, edges.leading.start, edges.leading.end, existing) : null;
  const trail = edges.trailing ? await liveEdgeStats(db, siteId, edges.trailing.start, edges.trailing.end, existing) : null;

  const visitRows = await db.prepare(`
    SELECT v.first, v.last, v.pv, v.metric_start, v.metric_duration, v.metric_bounce
    FROM dash_visit v
    WHERE v.site_id=? AND v.first<? AND v.last>=?
  `).bind(siteId, stop, period.startTs).all<{
    first: number; last: number; pv: number; metric_start: number | null; metric_duration: number | null; metric_bounce: number;
  }>();

  const uvHours = await db.prepare(`
    SELECT hour_ts, visitor_id FROM dash_uv_hour WHERE site_id=? AND hour_ts>=? AND hour_ts<=?
  `).bind(siteId, hourLo, hourHi).all<{ hour_ts: number; visitor_id: string }>();

  const engage = await db.prepare(`
    SELECT hour_ts, session_id, dwell_ms, scroll_max FROM dash_engage_hour
    WHERE site_id=? AND hour_ts>=? AND hour_ts<=?
  `).bind(siteId, hourLo, hourHi).all<{ hour_ts: number; session_id: string; dwell_ms: number; scroll_max: number | null }>();

  const out: ReportRow[] = [];
  for (let i = 0; i < buckets.length; i++) {
    const b = buckets[i];
    if (b.start >= stop) {
      out.push(emptyRow(i));
      continue;
    }
    const a = b.start;
    const z = Math.min(b.end, stop);
    const row = emptyRow(i);
    const bucketHours = completeHours(a, z, tz);
    const bucketPartial = period.subDay ? partialHours(a, z, tz) : { leading: null, trailing: null };
    const useCurrent = !period.subDay;
    const hset = new Set(bucketHours);
    if (useCurrent) {
      const ch = localHourStart(z - 1, tz);
      if (ch >= localHourStart(a, tz)) hset.add(ch);
    }
    const addEdge = (edge: { start: number; end: number } | null, stats: typeof lead) => {
      if (!edge || !stats || edge.end <= a || edge.start >= z) return;
      if (edge.start >= a && edge.end <= z) {
        row.pageviews += stats.pageviews;
        row.events += stats.events;
        row.conversions += stats.conversions;
        row.clean += stats.clean;
        row.suspect += stats.suspect;
        row.bot += stats.bot;
        row.crawler += stats.crawler;
        row.revenue += stats.revenue ?? 0;
        row.total_revenue = (row.total_revenue ?? 0) + (stats.revenue ?? 0);
      }
    };

    const visitors = new Set<string>();
    for (const u of uvHours.results) {
      if (hset.has(u.hour_ts)) visitors.add(u.visitor_id);
    }
    if (bucketPartial.leading && lead) {
      for (const id of lead.visitor_ids) visitors.add(id);
    }
    if (bucketPartial.trailing && trail) {
      for (const id of trail.visitor_ids) visitors.add(id);
    }
    for (const h of hset) {
      const agg = byHour.get(h);
      if (!agg) continue;
      row.pageviews += agg.pageviews;
      row.events += agg.events;
      row.conversions += agg.conversions;
      row.clean += agg.clean;
      row.suspect += agg.suspect;
      row.bot += agg.bot;
      row.crawler += agg.crawler;
      row.revenue += agg.revenue_usd ?? 0;
      row.total_revenue = (row.total_revenue ?? 0) + (agg.revenue_usd ?? 0);
    }
    addEdge(bucketPartial.leading, lead);
    addEdge(bucketPartial.trailing, trail);

    row.visitors = visitors.size;

    let visits = 0;
    let bounceSum = 0;
    let bounceN = 0;
    let durSum = 0;
    let durN = 0;
    let single = 0;
    for (const v of visitRows.results) {
      if (!(v.first < z && v.last >= a)) continue;
      visits += 1;
      if (v.pv <= 1) single += 1;
      if (v.metric_start != null && v.metric_start >= a && v.metric_start < z) {
        bounceSum += v.metric_bounce ? 1 : 0;
        bounceN += 1;
        if (v.metric_duration != null) {
          durSum += v.metric_duration;
          durN += 1;
        }
      }
    }
    row.visits = visits;
    row.single_page_rate = visits ? single / visits : null;
    row.bounce_rate = bounceN ? Math.round(10000 * bounceSum / bounceN) / 10000 : null;
    row.visit_duration_ms = durN ? Math.round(durSum / durN) : null;
    row.views_per_visit = visits ? Math.round(100 * row.pageviews / visits) / 100 : null;

    const dwellBySession = new Map<string, { dwell: number; scroll: number | null }>();
    for (const e of engage.results) {
      if (!hset.has(e.hour_ts)) continue;
      const cur = dwellBySession.get(e.session_id) ?? { dwell: 0, scroll: null };
      cur.dwell += e.dwell_ms;
      if (e.scroll_max != null) cur.scroll = Math.max(cur.scroll ?? 0, e.scroll_max);
      dwellBySession.set(e.session_id, cur);
    }
    if (dwellBySession.size) {
      let dsum = 0, ssum = 0, sn = 0;
      for (const v of dwellBySession.values()) {
        dsum += v.dwell;
        if (v.scroll != null) { ssum += v.scroll; sn += 1; }
      }
      row.avg_duration_ms = Math.round(dsum / dwellBySession.size);
      row.scroll_depth = sn ? Math.round(ssum / sn) : null;
    }
    out.push(row);
  }
  return out;
}

export type SummaryBreakdownRaw = {
  key: string; uv: number; pv: number; events: number; pv_clean: number; uv_clean: number;
  sales: number; total: number | null; currency: string | null; revenue: number;
  denominator: number; group_denominator: number; visits?: number; bounces?: number; bounce_sessions?: number;
  visit_uv?: number; visit_duration?: number; total_duration_ms?: number;
  time_on_page?: number; scroll_depth?: number; exit_pageviews?: number;
};

const DIM_LIVE: Record<string, { keySql: string; extra?: string; join?: 'session' | 'visit' }> = {
  page: { keySql: 't.path' },
  browser: { keySql: "COALESCE(t.browser,'(unknown)')" },
  os: { keySql: "COALESCE(t.os,'(unknown)')" },
  region: { keySql: "COALESCE(t.region,'(unknown)')" },
  city: { keySql: "COALESCE(t.city,'(unknown)')" },
  utm_source: { keySql: "COALESCE(t.utm_source,'(unknown)')" },
  utm_term: { keySql: "COALESCE(t.utm_term,'(unknown)')" },
  utm_content: { keySql: "COALESCE(t.utm_content,'(unknown)')" },
  ft_source: { keySql: 't.ft_source' },
  ft_medium: { keySql: 't.ft_medium' },
  ft_campaign: { keySql: 't.ft_campaign' },
  goal: { keySql: 't.event', extra: CONVERSION },
  source: { keySql: "COALESCE(s.source,'(direct)')", join: 'session' },
  channel: { keySql: "COALESCE(s.channel,'(unknown)')", join: 'session' },
  referrer: { keySql: "COALESCE(NULLIF(s.referrer,''),'(none)')", join: 'session' },
  utm_campaign: { keySql: 's.campaign', join: 'session' },
  utm_medium: { keySql: 's.medium', join: 'session' },
  country: { keySql: "COALESCE(s.country,'(unknown)')", join: 'session' },
  device: { keySql: "COALESCE(s.device_type,'(unknown)')", join: 'session' },
  entry_page: { keySql: 'v.entry', join: 'visit' },
  exit_page: { keySql: 'v.exit', join: 'visit' },
};

async function liveEdgeDim(
  db: D1Database, siteId: string, dim: string, start: number, end: number, existing: Set<string>,
): Promise<{ uv: Map<string, string[]>; agg: Map<string, { pv: number; events: number; pv_clean: number; sales: number; total: number; revenue: number; currency: string | null }> }> {
  const empty = { uv: new Map<string, string[]>(), agg: new Map<string, { pv: number; events: number; pv_clean: number; sales: number; total: number; revenue: number; currency: string | null }>() };
  if (end <= start) return empty;
  const spec = DIM_LIVE[dim];
  if (!spec) return empty;
  const tables = tablesForSpan(start, end, existing);
  if (!tables.length) return empty;
  const extra = spec.extra ? ` AND ${spec.extra}` : '';
  const join = spec.join === 'session'
    ? 'JOIN sessions s ON s.site_id=t.site_id AND s.session_id=t.session_id'
    : spec.join === 'visit'
      ? 'JOIN dash_visit v ON v.site_id=t.site_id AND v.session_id=t.session_id AND v.visit_no=0'
      : '';
  const parts = tables.map((table) => `
    SELECT ${spec.keySql} AS key, t.visitor_id, t.event, t.verdict, t.revenue, t.revenue_usd, t.currency
    ${siteTsFrom(table)} ${join}
    WHERE t.site_id=? AND t.ts>=? AND t.ts<? AND ${ELIGIBLE}${extra}
      AND ${spec.keySql} IS NOT NULL AND ${spec.keySql}<>''`);
  const binds = tables.flatMap(() => [siteId, start, end]);
  const pvSql = dim === 'goal' ? 'COUNT(*)' : "SUM(t.event='pageview')";
  const agg = await db.prepare(`
    SELECT key, COALESCE(${pvSql},0) AS pv, COUNT(*) AS events,
      COALESCE(SUM(t.verdict NOT IN ('bot','crawler') AND ${dim === 'goal' ? '1' : "t.event='pageview'"}),0) AS pv_clean,
      COUNT(t.revenue) AS sales, SUM(t.revenue) AS total, COALESCE(SUM(t.revenue_usd),0) AS revenue,
      CASE WHEN COUNT(DISTINCT CASE WHEN t.revenue IS NOT NULL THEN UPPER(COALESCE(t.currency,'USD')) END)=1
        THEN MAX(CASE WHEN t.revenue IS NOT NULL THEN UPPER(COALESCE(t.currency,'USD')) END) END AS currency
    FROM (${parts.join(' UNION ALL ')}) t
    GROUP BY key
  `).bind(...binds).all<{ key: string; pv: number; events: number; pv_clean: number; sales: number; total: number; revenue: number; currency: string | null }>();
  const uvRows = await db.prepare(`
    SELECT key, visitor_id FROM (${parts.join(' UNION ALL ')}) t
    WHERE t.visitor_id IS NOT NULL AND t.visitor_id<>''
  `).bind(...binds).all<{ key: string; visitor_id: string }>();
  const uv = new Map<string, string[]>();
  for (const r of uvRows.results) {
    const list = uv.get(r.key) ?? [];
    list.push(r.visitor_id);
    uv.set(r.key, list);
  }
  const aggMap = new Map(agg.results.map((r) => [r.key, r]));
  return { uv, agg: aggMap };
}

export async function breakdownFromSummary(
  db: D1Database, siteId: string, dim: string, period: Period, limit: number,
): Promise<SummaryBreakdownRaw[] | null> {
  if (!await summaryCoverageOk(db, siteId, period)) return null;
  const stop = Math.min(period.endTs, period.now + 1);
  const tz = period.tz;
  const hours = completeHours(period.startTs, stop, tz);
  const current = localHourStart(stop - 1, tz);
  const summaryHours = period.subDay ? hours : [...hours, ...(hours.includes(current) ? [] : [current])]
    .filter((h) => h >= localHourStart(period.startTs, tz) && h <= current);
  const edges = period.subDay ? partialHours(period.startTs, stop, tz) : { leading: null, trailing: null };
  if (!summaryHours.length && !edges.leading && !edges.trailing) return null;
  const hourLo = summaryHours.length ? Math.min(...summaryHours) : current;
  const hourHi = summaryHours.length ? Math.max(...summaryHours) : current;

  const existing = await existingEventTables(db);
  const lead = edges.leading ? await liveEdgeDim(db, siteId, dim, edges.leading.start, edges.leading.end, existing) : null;
  const trail = edges.trailing ? await liveEdgeDim(db, siteId, dim, edges.trailing.start, edges.trailing.end, existing) : null;
  const leadUv = edges.leading ? await liveEdgeStats(db, siteId, edges.leading.start, edges.leading.end, existing) : null;
  const trailUv = edges.trailing ? await liveEdgeStats(db, siteId, edges.trailing.start, edges.trailing.end, existing) : null;

  const denomRow = await db.prepare(`
    SELECT visitor_id FROM dash_uv_hour
    WHERE site_id=? AND hour_ts>=? AND hour_ts<=?
  `).bind(siteId, hourLo, hourHi).all<{ visitor_id: string }>();
  const denomSet = new Set(denomRow.results.map((r) => r.visitor_id));
  for (const id of leadUv?.visitor_ids ?? []) denomSet.add(id);
  for (const id of trailUv?.visitor_ids ?? []) denomSet.add(id);
  const denominator = denomSet.size;

  const eventRows = await db.prepare(`
    SELECT key,
      SUM(pageviews) AS pv, SUM(events) AS events, SUM(pv_clean) AS pv_clean,
      SUM(conversions) AS conversions, SUM(revenue) AS total, SUM(revenue_usd) AS revenue,
      SUM(sales) AS sales, MAX(currency) AS currency
    FROM dash_dim_hour
    WHERE site_id=? AND dim=? AND hour_ts>=? AND hour_ts<=? AND key IS NOT NULL AND key<>''
    GROUP BY key
  `).bind(siteId, dim, hourLo, hourHi).all<{
    key: string; pv: number; events: number; pv_clean: number; conversions: number;
    total: number | null; revenue: number; sales: number; currency: string | null;
  }>();

  const uvRows = await db.prepare(`
    SELECT key, visitor_id
    FROM dash_dim_uv
    WHERE site_id=? AND dim=? AND hour_ts>=? AND hour_ts<=?
  `).bind(siteId, dim, hourLo, hourHi).all<{ key: string; visitor_id: string }>();
  const uvSetByKey = new Map<string, Set<string>>();
  const addUv = (key: string, id: string) => {
    let set = uvSetByKey.get(key);
    if (!set) { set = new Set(); uvSetByKey.set(key, set); }
    set.add(id);
  };
  for (const r of uvRows.results) addUv(r.key, r.visitor_id);
  for (const [key, ids] of lead?.uv ?? []) for (const id of ids) addUv(key, id);
  for (const [key, ids] of trail?.uv ?? []) for (const id of ids) addUv(key, id);
  const uvByKey = new Map([...uvSetByKey].map(([k, s]) => [k, s.size]));

  const includeVisits = ['page', 'entry_page', 'exit_page', 'source', 'channel', 'referrer', 'utm_campaign', 'utm_medium', 'country', 'device'].includes(dim);
  const visitKeySql: Record<string, string> = {
    page: 'entry', entry_page: 'entry', exit_page: 'exit',
    source: "COALESCE(source,'(direct)')",
    channel: "COALESCE(channel,'(unknown)')",
    referrer: "COALESCE(NULLIF(referrer,''),'(none)')",
    utm_campaign: 'campaign', utm_medium: 'medium',
    country: "COALESCE(country,'(unknown)')",
    device: "COALESCE(device,'(unknown)')",
  };
  const visitByKey = new Map<string, { visits: number; visit_uv: number; bounce_sessions: number; bounces: number; visit_duration: number | null }>();
  if (includeVisits && visitKeySql[dim]) {
    const k = visitKeySql[dim];
    const overlap = await db.prepare(`
      SELECT ${k} AS key, COUNT(*) AS visits, COUNT(DISTINCT visitor_id) AS visit_uv
      FROM dash_visit
      WHERE site_id=? AND first<? AND last>=? AND ${k} IS NOT NULL AND ${k}<>''
      GROUP BY ${k}
    `).bind(siteId, stop, period.startTs).all<{ key: string; visits: number; visit_uv: number }>();
    const bounce = await db.prepare(`
      SELECT ${k} AS key, COUNT(*) AS bounce_sessions, SUM(metric_bounce) AS bounces,
        ROUND(AVG(metric_duration)/1000.0) AS visit_duration
      FROM dash_visit
      WHERE site_id=? AND metric_start>=? AND metric_start<? AND ${k} IS NOT NULL AND ${k}<>''
      GROUP BY ${k}
    `).bind(siteId, period.startTs, stop).all<{ key: string; bounce_sessions: number; bounces: number; visit_duration: number | null }>();
    const bounceMap = new Map(bounce.results.map((r) => [r.key, r]));
    for (const r of overlap.results) {
      const q = bounceMap.get(r.key);
      visitByKey.set(r.key, {
        visits: r.visits, visit_uv: r.visit_uv,
        bounce_sessions: q?.bounce_sessions ?? 0, bounces: q?.bounces ?? 0,
        visit_duration: q?.visit_duration ?? null,
      });
    }
  }

  let exitPageviews = new Map<string, number>();
  if (dim === 'exit_page') {
    const rows = await db.prepare(`
      SELECT key, SUM(pageviews) AS views FROM dash_dim_hour
      WHERE site_id=? AND dim='page' AND hour_ts>=? AND hour_ts<=?
      GROUP BY key
    `).bind(siteId, hourLo, hourHi).all<{ key: string; views: number }>();
    exitPageviews = new Map(rows.results.map((r) => [r.key, r.views]));
  }

  const keys = new Set([
    ...eventRows.results.map((r) => r.key),
    ...uvByKey.keys(),
    ...(lead ? lead.agg.keys() : []),
    ...(trail ? trail.agg.keys() : []),
  ]);
  const rows: SummaryBreakdownRaw[] = [];
  for (const key of keys) {
    const e = eventRows.results.find((r) => r.key === key);
    const edgeA = lead?.agg.get(key);
    const edgeB = trail?.agg.get(key);
    const pv = (e?.pv ?? 0) + (edgeA?.pv ?? 0) + (edgeB?.pv ?? 0);
    const events = (e?.events ?? 0) + (edgeA?.events ?? 0) + (edgeB?.events ?? 0);
    const pv_clean = (e?.pv_clean ?? 0) + (edgeA?.pv_clean ?? 0) + (edgeB?.pv_clean ?? 0);
    const sales = (e?.sales ?? 0) + (edgeA?.sales ?? 0) + (edgeB?.sales ?? 0);
    const total = (e?.total ?? 0) + (edgeA?.total ?? 0) + (edgeB?.total ?? 0);
    const revenue = (e?.revenue ?? 0) + (edgeA?.revenue ?? 0) + (edgeB?.revenue ?? 0);
    const uv = uvByKey.get(key) ?? 0;
    const v = visitByKey.get(key);
    rows.push({
      key, uv, pv, events, pv_clean, uv_clean: uv,
      sales, total: sales ? total : null, currency: e?.currency ?? edgeA?.currency ?? edgeB?.currency ?? null, revenue,
      denominator, group_denominator: uv,
      visits: v?.visits, bounces: v?.bounces, bounce_sessions: v?.bounce_sessions,
      visit_uv: v?.visit_uv, visit_duration: v?.visit_duration ?? undefined,
      exit_pageviews: dim === 'exit_page' ? exitPageviews.get(key) : undefined,
    });
  }
  const isEntryExit = dim === 'entry_page' || dim === 'exit_page';
  rows.sort((a, b) => {
    const ua = isEntryExit ? (a.visit_uv ?? 0) : a.uv;
    const ub = isEntryExit ? (b.visit_uv ?? 0) : b.uv;
    if (ub !== ua) return ub - ua;
    if (b.pv !== a.pv) return b.pv - a.pv;
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
  });
  return rows.slice(0, limit);
}
