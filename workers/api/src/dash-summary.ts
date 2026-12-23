/**
 * Hourly dashboard summaries. Unfiltered overview / timeseries / breakdown
 * aggregate in SQL against dash_* (one dimension at a time). Refresh stages
 * the event window once, then derives every dim from that stage.
 *
 * Period UV is COUNT(DISTINCT visitor_id), never SUM of hourly UVs.
 * Cron: `5 * * * *`. Lag up to ~65 minutes. Current in-progress hour is
 * served from the last write (or treated as empty until :05).
 */

import { monthSuffix, eventsTableName, RESERVED_EVENTS_SQL } from '../../../shared/events';
import { SESSION_MAX_SPAN_MS } from '../../../shared/ids';
import { localDaySpan, localYMD, tzOffsetMs } from '../../../shared/tz';
import { visitEventPredicate } from './dashboard-opt';
import type { Period } from './queries';
import type { ReportBucket, ReportRow } from './plausible-report';

export const HOUR_MS = 3_600_000;
export const COVER_HOURS = 25;
/** Closed hours of the current local day, plus previous+current, in one run. */
export const MAX_HOURS_PER_RUN = 24;
/** Older gaps (the 25h window behind today) after today is filled. */
export const MAX_OLDER_HOURS_PER_RUN = 6;
export const RETENTION_MS = 40 * 86_400_000;
/** After an hour closes, the next :05 cron should rewrite it. Until then (and
 *  a short grace) coverage still serves the in-hour write. Past the grace a
 *  closed hour with updated_at < hour_end is treated as missing. */
export const SETTLE_GRACE_MS = 10 * 60 * 1000;

const ELIGIBLE = visitEventPredicate('e');
const CONVERSION = `e.event NOT IN (${RESERVED_EVENTS_SQL},'engagement')`;
const ENGAGEMENT = "('page_leave','page_pulse','engagement')";

export function localHourStart(ts: number, tz: string): number {
  // tzOffsetMs drops sub-second parts, so pin the instant to whole seconds
  // or the returned offset includes -ms and this function becomes identity.
  const offset = tzOffsetMs(Math.floor(ts / 1000) * 1000, tz);
  return Math.floor((ts + offset) / HOUR_MS) * HOUR_MS - offset;
}

/** First instant after this local hour, DST-safe (spring-forward skip / fall-back long hour). */
export function localHourEnd(hourTs: number, tz: string): number {
  let lo = hourTs + 1;
  let hi = hourTs + HOUR_MS;
  while (localHourStart(hi, tz) === hourTs) hi += HOUR_MS;
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (localHourStart(mid, tz) === hourTs) lo = mid + 1;
    else hi = mid;
  }
  return hi;
}

export type HourBucket = { hour_ts: number; start: number; end: number };

export function hourBuckets(from: number, to: number, tz: string): HourBucket[] {
  const out: HourBucket[] = [];
  let t = from;
  let guard = 0;
  while (t < to && guard++ < 2000) {
    const hour_ts = localHourStart(t, tz);
    const end = localHourEnd(hour_ts, tz);
    out.push({ hour_ts, start: Math.max(hour_ts, from), end: Math.min(end, to) });
    if (end <= t) break;
    t = end;
  }
  return out;
}

export function completeHours(startTs: number, stop: number, tz: string): number[] {
  return hourBuckets(startTs, stop, tz)
    .map((h) => h.hour_ts)
    .filter((h) => h >= startTs && localHourEnd(h, tz) <= stop);
}

export function partialHours(startTs: number, stop: number, tz: string): {
  leading: { start: number; end: number } | null;
  trailing: { start: number; end: number } | null;
} {
  const first = localHourStart(startTs, tz);
  const last = localHourStart(stop - 1, tz);
  const firstEnd = localHourEnd(first, tz);
  const lastEnd = localHourEnd(last, tz);
  const leading = first < startTs ? { start: startTs, end: Math.min(firstEnd, stop) } : null;
  const trailing = lastEnd > stop && last >= startTs ? { start: Math.max(last, startTs), end: stop } : null;
  return { leading, trailing };
}

function siteTsFrom(table: string): string {
  return `FROM ${table} t INDEXED BY idx_ev${table.slice(7)}_site_ts`;
}

function sessionFrom(table: string): string {
  return `FROM c CROSS JOIN ${table} t INDEXED BY idx_ev${table.slice(7)}_session
       ON t.session_id=c.session_id AND t.site_id=c.site_id`;
}

function tablesForSpan(startTs: number, endTs: number, existing: Set<string>): string[] {
  const months = new Set<string>();
  for (let ts = startTs; ts < endTs; ts += 20 * 86_400_000) months.add(monthSuffix(ts));
  months.add(monthSuffix(startTs));
  months.add(monthSuffix(endTs - 1));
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

type DimSpec = { dim: string; keySql: string; extraWhere?: string; pvSql?: string; joinVisit?: boolean };

const EVENT_DIMS: DimSpec[] = [
  { dim: 'page', keySql: 'e.path' },
  { dim: 'browser', keySql: "COALESCE(e.browser,'(unknown)')" },
  { dim: 'os', keySql: "COALESCE(e.os,'(unknown)')" },
  { dim: 'region', keySql: "COALESCE(e.region,'(unknown)')" },
  { dim: 'city', keySql: "COALESCE(e.city,'(unknown)')" },
  { dim: 'utm_source', keySql: "COALESCE(e.utm_source,'(unknown)')" },
  { dim: 'utm_term', keySql: "COALESCE(e.utm_term,'(unknown)')" },
  { dim: 'utm_content', keySql: "COALESCE(e.utm_content,'(unknown)')" },
  { dim: 'ft_source', keySql: 'e.ft_source' },
  { dim: 'ft_medium', keySql: 'e.ft_medium' },
  { dim: 'ft_campaign', keySql: 'e.ft_campaign' },
  { dim: 'goal', keySql: 'e.event', extraWhere: CONVERSION, pvSql: 'COUNT(*)' },
];

const SESSION_DIMS: DimSpec[] = [
  { dim: 'source', keySql: "COALESCE(e.source,'(direct)')" },
  { dim: 'channel', keySql: "COALESCE(e.channel,'(unknown)')" },
  { dim: 'referrer', keySql: "COALESCE(NULLIF(e.referrer,''),'(none)')" },
  { dim: 'utm_campaign', keySql: 'e.campaign' },
  { dim: 'utm_medium', keySql: 'e.medium' },
  { dim: 'country', keySql: "COALESCE(e.country,'(unknown)')" },
  { dim: 'device', keySql: "COALESCE(e.device_type,'(unknown)')" },
];

const ENTRY_DIMS: DimSpec[] = [
  { dim: 'entry_page', keySql: 'v.entry', joinVisit: true },
  { dim: 'exit_page', keySql: 'v.exit', joinVisit: true },
];

const ALL_DIMS = [...EVENT_DIMS, ...SESSION_DIMS, ...ENTRY_DIMS];

export const DASH_DIM_HOUR_DELETE_SQL =
  'DELETE FROM dash_dim_hour INDEXED BY idx_dash_dim_hour_site_hour WHERE site_id=? AND hour_ts>=? AND hour_ts<=?';
export const DASH_DIM_UV_DELETE_SQL =
  'DELETE FROM dash_dim_uv INDEXED BY idx_dash_dim_uv_site_hour WHERE site_id=? AND hour_ts>=? AND hour_ts<=?';
export const DASH_VISIT_SPAN_SQL =
  'SELECT first, last, pv FROM dash_visit WHERE site_id=? AND last>=? AND last<? AND first<?';
export const DASH_SITE_HOUR_RANGE_SQL =
  'SELECT hour_ts, visits, single_page, bounce_n, bounce_sum, duration_n, duration_sum FROM dash_site_hour WHERE site_id=? AND hour_ts>=? AND hour_ts<?';

function dimUnpivotJson(): string {
  const pairs = [...EVENT_DIMS, ...SESSION_DIMS].map((spec) => {
    if (spec.dim === 'goal') {
      return `json_array('goal', CASE WHEN ${CONVERSION} THEN e.event END)`;
    }
    return `json_array('${spec.dim}', ${spec.keySql})`;
  });
  return `json_array(${pairs.join(',')})`;
}

export function coverageHours(startTs: number, stop: number, now: number, tz: string): number[] {
  const current = localHourStart(now, tz);
  const first = localHourStart(startTs, tz);
  const skipLeading = first < startTs ? first : null;
  return hourBuckets(startTs, Math.min(stop, now + 1), tz)
    .map((h) => h.hour_ts)
    .filter((h) => h < current)
    .filter((h) => skipLeading == null || h !== skipLeading);
}

export function hourIsSettled(hourTs: number, updatedAt: number | undefined, now: number, tz: string): boolean {
  if (updatedAt == null) return false;
  const end = localHourEnd(hourTs, tz);
  if (end > now) return true;
  if (updatedAt >= end) return true;
  return now < end + SETTLE_GRACE_MS;
}

function isFilled(h: number, now: number, tz: string, present: Set<number> | Map<number, number>): boolean {
  if (present instanceof Map) return hourIsSettled(h, present.get(h), now, tz);
  return present.has(h);
}

export function pickRebuildHours(now: number, tz: string, present: Set<number> | Map<number, number>): number[] {
  const current = localHourStart(now, tz);
  const ymd = localYMD(now, tz);
  const todayStart = localDaySpan(tz, ymd.y, ymd.m0, ymd.d).startTs;
  const window: number[] = [];
  let h = localHourStart(now - COVER_HOURS * HOUR_MS, tz);
  for (let i = 0; i < 200 && h <= current; i++) {
    window.push(h);
    const end = localHourEnd(h, tz);
    if (end <= h) break;
    h = end;
  }
  const prev = window.filter((x) => x < current).at(-1);
  const must = [prev, current].filter((x): x is number => x != null);
  const missing = window.filter((x) => !must.includes(x) && !isFilled(x, now, tz, present));
  const todayMissing = missing.filter((x) => x >= todayStart);
  const olderMissing = missing.filter((x) => x < todayStart);
  const extra = todayMissing.length
    ? todayMissing.slice(-(MAX_HOURS_PER_RUN - must.length))
    : olderMissing.slice(-MAX_OLDER_HOURS_PER_RUN);
  return [...new Set([...must, ...extra])].sort((a, b) => a - b);
}

export function contiguousRanges(hours: number[], tz: string): { from: number; to: number }[] {
  if (!hours.length) return [];
  const sorted = [...hours].sort((a, b) => a - b);
  const ranges: { from: number; to: number }[] = [];
  let from = sorted[0]!;
  let to = localHourEnd(sorted[0]!, tz);
  for (let i = 1; i < sorted.length; i++) {
    const h = sorted[i]!;
    if (h <= to + 1) to = localHourEnd(h, tz);
    else {
      ranges.push({ from, to });
      from = h;
      to = localHourEnd(h, tz);
    }
  }
  ranges.push({ from, to });
  return ranges;
}

/** One cron may pick a full local day; rewrite in 6h windows so a single D1 batch stays at 6h scale. */
export function chunkRefreshRanges(
  hours: number[], tz: string, size = MAX_OLDER_HOURS_PER_RUN,
): { from: number; to: number }[] {
  const out: { from: number; to: number }[] = [];
  for (const range of contiguousRanges(hours, tz)) {
    const parts = hourBuckets(range.from, range.to, tz);
    for (let i = 0; i < parts.length; i += size) {
      const chunk = parts.slice(i, i + size);
      out.push({ from: chunk[0]!.start, to: chunk.at(-1)!.end });
    }
  }
  return out;
}

/** Hours that overlap [start,end) but whose local hour started before start (24h leading fragment). */
export function bucketLeadingPartials(
  start: number, end: number, tz: string,
): { start: number; end: number }[] {
  if (start >= end) return [];
  return hourBuckets(start, end, tz)
    .filter((h) => h.hour_ts < start)
    .map((h) => ({ start: h.start, end: h.end }));
}

/** True when the bin is a single local hour (possibly the in-progress hour). */
export function bucketIsSingleHour(start: number, end: number, tz: string): boolean {
  if (end <= start) return true;
  const hs = localHourStart(start, tz);
  return hs === start && end <= localHourEnd(hs, tz);
}

function hourCase(hours: HourBucket[]): { sql: string; binds: number[] } {
  if (!hours.length) return { sql: 'NULL', binds: [] };
  const whens = hours.map(() => 'WHEN t.ts>=? AND t.ts<? THEN ?').join(' ');
  return { sql: `CASE ${whens} END`, binds: hours.flatMap((h) => [h.start, h.end, h.hour_ts]) };
}

async function presentHours(db: D1Database, siteId: string, from: number, to: number): Promise<Map<number, number>> {
  const rows = await db.prepare(
    'SELECT hour_ts, updated_at FROM dash_site_hour WHERE site_id=? AND hour_ts>=? AND hour_ts<?',
  ).bind(siteId, from, to).all<{ hour_ts: number; updated_at: number | null }>();
  return new Map(rows.results.map((r) => [r.hour_ts, r.updated_at ?? 0]));
}

async function runBatch(db: D1Database, stmts: D1PreparedStatement[]): Promise<void> {
  if (typeof db.batch === 'function') {
    await db.batch(stmts);
    return;
  }
  for (const s of stmts) await s.run();
}

function dimFrom(spec: DimSpec): string {
  const visit = spec.joinVisit
    ? 'JOIN dash_visit v ON v.site_id=e.site_id AND v.session_id=e.session_id AND v.visit_no=0'
    : '';
  const extra = spec.extraWhere ? `AND ${spec.extraWhere}` : '';
  return `FROM dash_stage_event e ${visit} WHERE e.site_id=? AND ${ELIGIBLE} ${extra} AND ${spec.keySql} IS NOT NULL AND ${spec.keySql}<>''`;
}

function dimHourSelect(spec: DimSpec): string {
  const pv = spec.pvSql ?? "SUM(e.event='pageview')";
  const pvClean = spec.dim === 'goal'
    ? "SUM(e.verdict NOT IN ('bot','crawler'))"
    : "SUM(e.verdict NOT IN ('bot','crawler') AND e.event='pageview')";
  return `
    SELECT e.site_id, '${spec.dim}', e.hour_ts, ${spec.keySql},
      COALESCE(${pv},0), COUNT(*), COALESCE(SUM(${CONVERSION}),0),
      SUM(e.revenue), SUM(e.revenue_usd),
      CASE WHEN COUNT(DISTINCT CASE WHEN e.revenue IS NOT NULL THEN UPPER(COALESCE(e.currency,'USD')) END)=1
        THEN MAX(CASE WHEN e.revenue IS NOT NULL THEN UPPER(COALESCE(e.currency,'USD')) END) END,
      COUNT(e.revenue), COALESCE(${pvClean},0)
    ${dimFrom(spec)}
    GROUP BY e.site_id, e.hour_ts, ${spec.keySql}`;
}

function dimUvSelect(spec: DimSpec): string {
  return `
    SELECT DISTINCT e.site_id, '${spec.dim}', e.hour_ts, ${spec.keySql}, e.visitor_id
    ${dimFrom(spec)} AND e.visitor_id IS NOT NULL AND e.visitor_id<>''`;
}

async function refreshWindow(
  db: D1Database, siteId: string, tz: string, from: number, to: number, now: number, existing: Set<string>,
): Promise<void> {
  const hours = hourBuckets(from, to, tz);
  if (!hours.length) return;
  const hourLo = hours[0]!.hour_ts;
  const hourHi = hours.at(-1)!.hour_ts;
  const eventTables = tablesForSpan(from, to, existing);
  const minStarted = await db.prepare(
    'SELECT MIN(started_at) AS lo FROM sessions WHERE site_id=? AND last_active_at>=? AND started_at<?',
  ).bind(siteId, from, to).first<{ lo: number | null }>();
  const visitFrom = minStarted?.lo ?? from;
  const visitTables = tablesForSpan(visitFrom, now + 1, existing);
  const { sql: hourSql, binds: hourBinds } = hourCase(hours);
  const stmts: D1PreparedStatement[] = [];

  stmts.push(db.prepare('DELETE FROM dash_stage_event WHERE site_id=?').bind(siteId));

  if (eventTables.length) {
    const scan = eventTables.map((table) => `
      SELECT t.site_id, ${hourSql} AS hour_ts, t.id, t.visitor_id, t.session_id, t.ts, t.event, t.path,
             t.verdict, t.duration_ms, t.scroll_depth, t.browser, t.os, t.region, t.city,
             t.utm_source, t.utm_term, t.utm_content, t.ft_source, t.ft_medium, t.ft_campaign,
             t.revenue_usd, t.revenue, t.currency,
             s.source, s.country, s.device_type, s.channel, s.campaign, s.medium, s.referrer
      ${siteTsFrom(table)}
      JOIN sessions s ON s.site_id=t.site_id AND s.session_id=t.session_id
      WHERE t.site_id=? AND t.ts>=? AND t.ts<?`).join(' UNION ALL ');
    const binds = eventTables.flatMap(() => [...hourBinds, siteId, from, to]);
    stmts.push(db.prepare(`
      INSERT INTO dash_stage_event (
        site_id, hour_ts, id, visitor_id, session_id, ts, event, path, verdict, duration_ms, scroll_depth,
        browser, os, region, city, utm_source, utm_term, utm_content, ft_source, ft_medium, ft_campaign,
        revenue_usd, revenue, currency, source, country, device_type, channel, campaign, medium, referrer
      ) SELECT * FROM (${scan}) x WHERE x.hour_ts IS NOT NULL
    `).bind(...binds));
  }

  stmts.push(db.prepare(`
    DELETE FROM dash_visit WHERE site_id=? AND session_id IN (
      SELECT session_id FROM sessions WHERE site_id=? AND last_active_at>=? AND started_at<?
    )
  `).bind(siteId, siteId, from, to));

  if (visitTables.length) {
    const hist = visitTables.map((table) => `
      SELECT t.id, t.ts, t.event, t.path, t.verdict, t.session_id,
             c.visitor_id, c.source, c.country, c.device_type, c.channel, c.campaign, c.medium, c.referrer,
             c.started_at, c.last_pageview_at, c.is_bounce
      ${sessionFrom(table)}
      WHERE t.ts>=c.started_at AND t.ts<?`).join(' UNION ALL ');
    stmts.push(db.prepare(`
      WITH c AS MATERIALIZED (
        SELECT * FROM sessions WHERE site_id=? AND last_active_at>=? AND started_at<?
      ), hist AS (${hist})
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
    `).bind(siteId, from, to, ...visitTables.map(() => now + 1), siteId));
  }

  stmts.push(db.prepare('DELETE FROM dash_site_hour WHERE site_id=? AND hour_ts>=? AND hour_ts<=?').bind(siteId, hourLo, hourHi));
  stmts.push(db.prepare('DELETE FROM dash_uv_hour WHERE site_id=? AND hour_ts>=? AND hour_ts<=?').bind(siteId, hourLo, hourHi));
  stmts.push(db.prepare('DELETE FROM dash_engage_hour WHERE site_id=? AND hour_ts>=? AND hour_ts<=?').bind(siteId, hourLo, hourHi));
  stmts.push(db.prepare(DASH_DIM_HOUR_DELETE_SQL).bind(siteId, hourLo, hourHi));
  stmts.push(db.prepare(DASH_DIM_UV_DELETE_SQL).bind(siteId, hourLo, hourHi));

  stmts.push(db.prepare(`
    INSERT INTO dash_site_hour (site_id, hour_ts, pageviews, events, conversions, revenue_usd, revenue_events,
      clean, suspect, bot, crawler, updated_at)
    SELECT e.site_id, e.hour_ts,
      COALESCE(SUM(CASE WHEN ${ELIGIBLE} AND e.event='pageview' THEN 1 ELSE 0 END),0),
      COALESCE(SUM(CASE WHEN ${ELIGIBLE} THEN 1 ELSE 0 END),0),
      COALESCE(SUM(CASE WHEN ${ELIGIBLE} AND ${CONVERSION} THEN 1 ELSE 0 END),0),
      SUM(CASE WHEN ${ELIGIBLE} THEN e.revenue_usd END),
      COALESCE(SUM(CASE WHEN ${ELIGIBLE} AND e.revenue_usd IS NOT NULL THEN 1 ELSE 0 END),0),
      COALESCE(SUM(CASE WHEN ${ELIGIBLE} AND e.event='pageview' AND e.verdict='clean' THEN 1 ELSE 0 END),0),
      COALESCE(SUM(CASE WHEN ${ELIGIBLE} AND e.event='pageview' AND e.verdict='suspect' THEN 1 ELSE 0 END),0),
      COALESCE(SUM(CASE WHEN e.event='pageview' AND e.verdict='bot' THEN 1 ELSE 0 END),0),
      COALESCE(SUM(CASE WHEN e.event='pageview' AND e.verdict='crawler' THEN 1 ELSE 0 END),0),
      ?
    FROM dash_stage_event e
    WHERE e.site_id=?
    GROUP BY e.site_id, e.hour_ts
  `).bind(now, siteId));

  stmts.push(db.prepare(`
    INSERT OR IGNORE INTO dash_site_hour (site_id, hour_ts, pageviews, events, conversions, revenue_usd, revenue_events,
      clean, suspect, bot, crawler, updated_at)
    SELECT ?, CAST(value AS INTEGER), 0, 0, 0, NULL, 0, 0, 0, 0, 0, ?
    FROM json_each(?)
  `).bind(siteId, now, JSON.stringify(hours.map((h) => h.hour_ts))));

  stmts.push(db.prepare(`
    INSERT OR IGNORE INTO dash_uv_hour (site_id, hour_ts, visitor_id)
    SELECT DISTINCT e.site_id, e.hour_ts, e.visitor_id
    FROM dash_stage_event e
    WHERE e.site_id=? AND ${ELIGIBLE} AND e.visitor_id IS NOT NULL AND e.visitor_id<>''
  `).bind(siteId));

  stmts.push(db.prepare(`
    INSERT INTO dash_engage_hour (site_id, hour_ts, session_id, path, dwell_ms, scroll_max)
    SELECT e.site_id, e.hour_ts, e.session_id, COALESCE(e.path,''),
      SUM(e.duration_ms), MAX(e.scroll_depth)
    FROM dash_stage_event e
    WHERE e.site_id=? AND e.event IN ${ENGAGEMENT} AND e.verdict NOT IN ('bot','crawler')
      AND (e.duration_ms IS NOT NULL OR e.scroll_depth IS NOT NULL)
    GROUP BY e.site_id, e.hour_ts, e.session_id, COALESCE(e.path,'')
  `).bind(siteId));

  const unpivot = dimUnpivotJson();
  const dimAgg = `
    SELECT e.site_id, json_extract(j.value,'$[0]') AS dim, e.hour_ts, json_extract(j.value,'$[1]') AS key,
      SUM(CASE WHEN json_extract(j.value,'$[0]')='goal' THEN 1 ELSE e.event='pageview' END),
      COUNT(*),
      SUM(${CONVERSION}),
      SUM(e.revenue), SUM(e.revenue_usd),
      CASE WHEN COUNT(DISTINCT CASE WHEN e.revenue IS NOT NULL THEN UPPER(COALESCE(e.currency,'USD')) END)=1
        THEN MAX(CASE WHEN e.revenue IS NOT NULL THEN UPPER(COALESCE(e.currency,'USD')) END) END,
      COUNT(e.revenue),
      SUM(CASE WHEN json_extract(j.value,'$[0]')='goal' THEN e.verdict NOT IN ('bot','crawler')
        ELSE e.verdict NOT IN ('bot','crawler') AND e.event='pageview' END)
    FROM dash_stage_event e, json_each(${unpivot}) j
    WHERE e.site_id=? AND ${ELIGIBLE}
      AND json_extract(j.value,'$[1]') IS NOT NULL AND json_extract(j.value,'$[1]')<>''
    GROUP BY e.site_id, json_extract(j.value,'$[0]'), e.hour_ts, json_extract(j.value,'$[1]')`;
  const dimUv = `
    SELECT DISTINCT e.site_id, json_extract(j.value,'$[0]'), e.hour_ts, json_extract(j.value,'$[1]'), e.visitor_id
    FROM dash_stage_event e, json_each(${unpivot}) j
    WHERE e.site_id=? AND ${ELIGIBLE}
      AND json_extract(j.value,'$[1]') IS NOT NULL AND json_extract(j.value,'$[1]')<>''
      AND e.visitor_id IS NOT NULL AND e.visitor_id<>''`;
  const entryHour = ENTRY_DIMS.map(dimHourSelect).join('\n UNION ALL \n');
  const entryUv = ENTRY_DIMS.map(dimUvSelect).join('\n UNION ALL \n');
  stmts.push(db.prepare(`
    INSERT INTO dash_dim_hour (site_id, dim, hour_ts, key, pageviews, events, conversions, revenue, revenue_usd, currency, sales, pv_clean)
    ${dimAgg}
    UNION ALL
    ${entryHour}
  `).bind(siteId, ...ENTRY_DIMS.map(() => siteId)));
  stmts.push(db.prepare(`
    INSERT OR IGNORE INTO dash_dim_uv (site_id, dim, hour_ts, key, visitor_id)
    ${dimUv}
    UNION
    ${entryUv}
  `).bind(siteId, ...ENTRY_DIMS.map(() => siteId)));

  const hourJson = JSON.stringify(hours.map((h) => ({ hour_ts: h.hour_ts, start: h.start, end: h.end })));
  stmts.push(db.prepare(`
    WITH hours AS (
      SELECT CAST(json_extract(value,'$.hour_ts') AS INTEGER) AS hour_ts,
        json_extract(value,'$.start') AS a, json_extract(value,'$.end') AS z
      FROM json_each(?)
    ), ov AS (
      SELECT h.hour_ts, COUNT(*) AS visits, SUM(v.pv<=1) AS single_page
      FROM hours h
      JOIN dash_visit v ON v.site_id=? AND v.last>=h.a AND v.last<? AND v.first<h.z
      GROUP BY h.hour_ts
    ), ms AS (
      SELECT h.hour_ts, COUNT(*) AS bounce_n, SUM(v.metric_bounce) AS bounce_sum,
        COUNT(v.metric_duration) AS duration_n, SUM(v.metric_duration) AS duration_sum
      FROM hours h
      JOIN dash_visit v ON v.site_id=? AND v.metric_start>=h.a AND v.metric_start<h.z
      GROUP BY h.hour_ts
    )
    UPDATE dash_site_hour SET
      visits=COALESCE((SELECT visits FROM ov WHERE ov.hour_ts=dash_site_hour.hour_ts),0),
      single_page=COALESCE((SELECT single_page FROM ov WHERE ov.hour_ts=dash_site_hour.hour_ts),0),
      bounce_n=COALESCE((SELECT bounce_n FROM ms WHERE ms.hour_ts=dash_site_hour.hour_ts),0),
      bounce_sum=COALESCE((SELECT bounce_sum FROM ms WHERE ms.hour_ts=dash_site_hour.hour_ts),0),
      duration_n=COALESCE((SELECT duration_n FROM ms WHERE ms.hour_ts=dash_site_hour.hour_ts),0),
      duration_sum=(SELECT duration_sum FROM ms WHERE ms.hour_ts=dash_site_hour.hour_ts)
    WHERE site_id=? AND hour_ts>=? AND hour_ts<=?
  `).bind(hourJson, siteId, now + 1, siteId, siteId, hourLo, hourHi));

  stmts.push(db.prepare('DELETE FROM dash_stage_event WHERE site_id=?').bind(siteId));

  const cutoff = now - RETENTION_MS;
  stmts.push(db.prepare('DELETE FROM dash_site_hour WHERE site_id=? AND hour_ts<?').bind(siteId, cutoff));
  stmts.push(db.prepare('DELETE FROM dash_uv_hour WHERE site_id=? AND hour_ts<?').bind(siteId, cutoff));
  stmts.push(db.prepare(
    'DELETE FROM dash_dim_hour INDEXED BY idx_dash_dim_hour_site_hour WHERE site_id=? AND hour_ts<?',
  ).bind(siteId, cutoff));
  stmts.push(db.prepare(
    'DELETE FROM dash_dim_uv INDEXED BY idx_dash_dim_uv_site_hour WHERE site_id=? AND hour_ts<?',
  ).bind(siteId, cutoff));
  stmts.push(db.prepare('DELETE FROM dash_engage_hour WHERE site_id=? AND hour_ts<?').bind(siteId, cutoff));
  stmts.push(db.prepare('DELETE FROM dash_visit WHERE site_id=? AND last<?').bind(siteId, cutoff));

  await runBatch(db, stmts);
}

export async function refreshSiteDashSummary(
  db: D1Database, siteId: string, tz: string, now: number, existing?: Set<string>,
): Promise<{ hours: number[]; more: boolean } | null> {
  if (!await dashTablesReady(db)) return null;
  const tablesSet = existing ?? await existingEventTables(db);
  const coverFrom = localHourStart(now - COVER_HOURS * HOUR_MS, tz);
  const present = await presentHours(db, siteId, coverFrom, now + 1);
  const hours = pickRebuildHours(now, tz, present);
  for (const range of chunkRefreshRanges(hours, tz)) {
    await refreshWindow(db, siteId, tz, range.from, range.to, now, tablesSet);
  }
  const after = await presentHours(db, siteId, coverFrom, now + 1);
  const still = pickRebuildHours(now, tz, after).filter((h) => !hourIsSettled(h, after.get(h), now, tz) && h !== localHourStart(now, tz));
  return { hours, more: still.length > 0 };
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
  const need = coverageHours(period.startTs, stop, period.now, period.tz);
  if (!need.length) return false;
  const rows = await db.prepare(`
    SELECT hour_ts, updated_at FROM dash_site_hour
    WHERE site_id=? AND hour_ts IN (SELECT CAST(value AS INTEGER) FROM json_each(?))
  `).bind(siteId, JSON.stringify(need)).all<{ hour_ts: number; updated_at: number | null }>();
  if (rows.results.length < need.length) return false;
  const byHour = new Map(rows.results.map((r) => [r.hour_ts, r.updated_at ?? 0]));
  return need.every((h) => hourIsSettled(h, byHour.get(h), period.now, period.tz));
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

function eventUnion(tables: string[], cols: string): string {
  return tables.map((t) =>
    `SELECT ${cols} ${siteTsFrom(t)} WHERE t.site_id=? AND t.ts>=? AND t.ts<?`,
  ).join(' UNION ALL ');
}

export async function metricsFromSummary(
  db: D1Database, siteId: string, period: Period, buckets: ReportBucket[],
): Promise<ReportRow[] | null> {
  if (!buckets.length || minuteBuckets(buckets)) return null;
  if (!await summaryCoverageOk(db, siteId, period)) return null;
  const stop = Math.min(period.endTs, period.now + 1);
  const lead = period.subDay ? partialHours(period.startTs, stop, period.tz).leading : null;
  const existing = lead ? await existingEventTables(db) : new Set<string>();
  const leadTables = lead ? tablesForSpan(lead.start, lead.end, existing) : [];
  const leadSql = lead && leadTables.length
    ? eventUnion(leadTables, 't.visitor_id, t.event, t.verdict, t.revenue_usd, t.ts, t.duration_ms, t.scroll_depth, t.session_id')
    : null;
  const leadBinds = leadTables.flatMap(() => [siteId, lead!.start, lead!.end]);
  const elig = visitEventPredicate('e');
  const binPayload = buckets.map((b) => {
    const z = Math.min(b.end, stop);
    return {
      start: b.start,
      end: b.end,
      singleHour: bucketIsSingleHour(b.start, z, period.tz) ? 1 : 0,
    };
  });
  const multi = binPayload.filter((b, i) => !b.singleHour && buckets[i]!.start < stop);
  const anyMulti = multi.length > 0;
  const visLastLo = anyMulti ? Math.min(...multi.map((b) => b.start)) : 0;
  const visFirstHi = anyMulti ? Math.max(...multi.map((b) => Math.min(b.end, stop))) : 0;
  const visLastHi = visFirstHi + SESSION_MAX_SPAN_MS;

  const result = await db.prepare(`
    WITH bins AS MATERIALIZED (
      SELECT CAST(key AS INTEGER) AS slot, json_extract(value,'$.start') AS a,
        json_extract(value,'$.end') AS z, json_extract(value,'$.singleHour') AS singleHour
      FROM json_each(?)
    )
    ${leadSql ? `, lead_raw AS MATERIALIZED (${leadSql})` : ''}
    ${anyMulti ? `, vis AS MATERIALIZED (
      SELECT first, last, pv, metric_start, metric_duration, metric_bounce
      FROM dash_visit WHERE site_id=? AND last>=? AND last<? AND first<?
    )` : ''}
    SELECT b.slot,
      COALESCE(v.visits,0) AS visits,
      COALESCE(u.visitors,0) AS visitors,
      COALESCE(s.pageviews,0) AS pageviews,
      COALESCE(s.events,0) AS events,
      q.bounce_rate, q.visit_duration_ms,
      CASE WHEN v.visits>0 THEN ROUND(1.0*COALESCE(s.pageviews,0)/v.visits,2) END AS views_per_visit,
      CASE WHEN v.visits>0 THEN v.single_page_rate END AS single_page_rate,
      COALESCE(s.clean,0) AS clean, COALESCE(s.suspect,0) AS suspect,
      COALESCE(s.bot,0) AS bot, COALESCE(s.crawler,0) AS crawler,
      g.avg_duration_ms,
      COALESCE(s.conversions,0) AS conversions,
      s.revenue,
      COALESCE(c.converted_visitors,0) AS converted_visitors,
      COALESCE(s.revenue_events,0) AS revenue_events,
      s.total_revenue
    FROM bins b
    LEFT JOIN (
      SELECT slot, visits, single_page_rate FROM (
        SELECT b.slot, h.visits AS visits,
          CASE WHEN h.visits>0 THEN h.single_page*1.0/h.visits END AS single_page_rate
        FROM bins b JOIN dash_site_hour h ON h.site_id=? AND h.hour_ts=b.a
        WHERE b.singleHour
        ${anyMulti ? `UNION ALL
        SELECT b.slot, COUNT(*) AS visits, AVG(v.pv<=1) AS single_page_rate
        FROM bins b JOIN vis v ON v.first<b.z AND v.last>=b.a
        WHERE NOT b.singleHour
        GROUP BY b.slot` : ''}
      )
    ) v USING(slot)
    LEFT JOIN (
      SELECT slot, bounce_rate, visit_duration_ms FROM (
        SELECT b.slot,
          CASE WHEN h.bounce_n>0 THEN ROUND(h.bounce_sum*1.0/h.bounce_n,4) END AS bounce_rate,
          CASE WHEN h.duration_n>0 THEN CAST(h.duration_sum/h.duration_n AS INTEGER) END AS visit_duration_ms
        FROM bins b JOIN dash_site_hour h ON h.site_id=? AND h.hour_ts=b.a
        WHERE b.singleHour
        ${anyMulti ? `UNION ALL
        SELECT b.slot, ROUND(AVG(v.metric_bounce),4) AS bounce_rate,
          CAST(AVG(v.metric_duration) AS INTEGER) AS visit_duration_ms
        FROM bins b JOIN vis v ON v.metric_start>=b.a AND v.metric_start<b.z
        WHERE NOT b.singleHour
        GROUP BY b.slot` : ''}
      )
    ) q USING(slot)
    LEFT JOIN (
      SELECT slot, SUM(pageviews) AS pageviews, SUM(events) AS events, SUM(conversions) AS conversions,
        SUM(revenue) AS revenue, SUM(revenue) AS total_revenue, SUM(revenue_events) AS revenue_events,
        SUM(clean) AS clean, SUM(suspect) AS suspect, SUM(bot) AS bot, SUM(crawler) AS crawler
      FROM (
        SELECT b.slot, h.pageviews, h.events, h.conversions, h.revenue_usd AS revenue, h.revenue_events,
          h.clean, h.suspect, h.bot, h.crawler
        FROM bins b JOIN dash_site_hour h ON h.site_id=? AND h.hour_ts>=b.a AND h.hour_ts<b.z
        ${leadSql ? `UNION ALL
        SELECT b.slot,
          SUM(e.event='pageview' AND ${elig}),
          SUM(${elig}),
          SUM(${elig} AND ${CONVERSION}),
          SUM(CASE WHEN ${elig} THEN e.revenue_usd END),
          SUM(CASE WHEN ${elig} AND e.revenue_usd IS NOT NULL THEN 1 ELSE 0 END),
          SUM(e.event='pageview' AND e.verdict='clean' AND ${elig}),
          SUM(e.event='pageview' AND e.verdict='suspect' AND ${elig}),
          SUM(e.event='pageview' AND e.verdict='bot'),
          SUM(e.event='pageview' AND e.verdict='crawler')
        FROM bins b JOIN lead_raw e ON e.ts>=b.a AND e.ts<b.z
        GROUP BY b.slot` : ''}
      ) GROUP BY slot
    ) s USING(slot)
    LEFT JOIN (
      SELECT slot, COUNT(DISTINCT visitor_id) AS visitors FROM (
        SELECT b.slot, u.visitor_id FROM bins b
          JOIN dash_uv_hour u ON u.site_id=? AND u.hour_ts>=b.a AND u.hour_ts<b.z
        ${leadSql ? `UNION SELECT b.slot, e.visitor_id FROM bins b JOIN lead_raw e ON e.ts>=b.a AND e.ts<b.z
          WHERE ${elig} AND e.visitor_id IS NOT NULL AND e.visitor_id<>''` : ''}
      ) x GROUP BY slot
    ) u USING(slot)
    LEFT JOIN (
      SELECT slot, COUNT(DISTINCT visitor_id) AS converted_visitors FROM (
        SELECT b.slot, u.visitor_id FROM bins b
          JOIN dash_dim_uv u ON u.site_id=? AND u.dim='goal' AND u.hour_ts>=b.a AND u.hour_ts<b.z
        ${leadSql ? `UNION SELECT b.slot, e.visitor_id FROM bins b JOIN lead_raw e ON e.ts>=b.a AND e.ts<b.z
          WHERE ${elig} AND ${CONVERSION}` : ''}
      ) x GROUP BY slot
    ) c USING(slot)
    LEFT JOIN (
      SELECT slot, ROUND(AVG(dwell)) AS avg_duration_ms FROM (
        SELECT slot, session_id, SUM(dwell) AS dwell FROM (
          SELECT b.slot, e.session_id, e.dwell_ms AS dwell
          FROM bins b JOIN dash_engage_hour e ON e.site_id=? AND e.hour_ts>=b.a AND e.hour_ts<b.z
          ${leadSql ? `UNION ALL
          SELECT b.slot, e.session_id, e.duration_ms
          FROM bins b JOIN lead_raw e ON e.ts>=b.a AND e.ts<b.z
          WHERE e.event IN ${ENGAGEMENT} AND e.verdict NOT IN ('bot','crawler')
            AND (e.duration_ms IS NOT NULL OR e.scroll_depth IS NOT NULL)` : ''}
        ) GROUP BY slot, session_id
        HAVING SUM(dwell) IS NOT NULL
      ) GROUP BY slot
    ) g USING(slot)
    ORDER BY b.slot
  `).bind(
    JSON.stringify(binPayload),
    ...leadBinds,
    ...(anyMulti ? [siteId, visLastLo, visLastHi, visFirstHi] : []),
    siteId, siteId,
    siteId, siteId, siteId, siteId,
  ).all<ReportRow>();

  const bySlot = new Map(result.results.map((r) => [Number(r.slot), r]));
  return buckets.map((b, i) => {
    if (b.start >= stop) return emptyRow(i);
    const r = bySlot.get(i);
    if (!r) return emptyRow(i);
    return {
      ...emptyRow(i),
      ...r,
      slot: i,
      time_on_page: null,
      scroll_depth: null,
      revenue: r.revenue ?? null,
      total_revenue: r.total_revenue ?? null,
    };
  });
}

export type SummaryBreakdownRaw = {
  key: string; uv: number; pv: number; events: number; pv_clean: number; uv_clean: number;
  sales: number; total: number | null; currency: string | null; revenue: number;
  denominator: number; group_denominator: number; visits?: number; bounces?: number; bounce_sessions?: number;
  visit_uv?: number; visit_duration?: number; total_duration_ms?: number;
  time_on_page?: number; scroll_depth?: number; exit_pageviews?: number;
};

function dimLiveSpec(dim: string): DimSpec | undefined {
  return ALL_DIMS.find((d) => d.dim === dim);
}

export async function breakdownFromSummary(
  db: D1Database, siteId: string, dim: string, period: Period, limit: number,
): Promise<SummaryBreakdownRaw[] | null> {
  if (!await summaryCoverageOk(db, siteId, period)) return null;
  const spec = dimLiveSpec(dim);
  if (!spec) return null;
  const stop = Math.min(period.endTs, period.now + 1);
  const lastHi = stop + SESSION_MAX_SPAN_MS;
  const lead = period.subDay ? partialHours(period.startTs, stop, period.tz).leading : null;
  const existing = lead ? await existingEventTables(db) : new Set<string>();
  const leadTables = lead ? tablesForSpan(lead.start, lead.end, existing) : [];
  const leadJoin = spec.joinVisit
    ? 'JOIN dash_visit v ON v.site_id=t.site_id AND v.session_id=t.session_id AND v.visit_no=0'
    : SESSION_DIMS.some((d) => d.dim === dim)
      ? 'JOIN sessions s ON s.site_id=t.site_id AND s.session_id=t.session_id'
      : '';
  const liveKey = SESSION_DIMS.some((d) => d.dim === dim)
    ? spec.keySql.replace(/\be\./g, 's.')
    : spec.keySql.replace(/\be\./g, 't.');
  const extra = spec.extraWhere ? `AND ${spec.extraWhere.replace(/\be\./g, 'e.')}` : '';
  const elig = visitEventPredicate('e');
  const leadSql = lead && leadTables.length
    ? leadTables.map((table) => `
        SELECT ${liveKey} AS key, t.visitor_id, t.event, t.verdict, t.revenue, t.revenue_usd, t.currency,
          t.session_id, t.path, t.duration_ms, t.scroll_depth, t.ts
        ${siteTsFrom(table)} ${leadJoin}
        WHERE t.site_id=? AND t.ts>=? AND t.ts<?`).join(' UNION ALL ')
    : null;
  const leadBinds = leadTables.flatMap(() => [siteId, lead!.start, lead!.end]);
  const pvSql = dim === 'goal' ? 'COUNT(*)' : "SUM(e.event='pageview')";
  const pvClean = dim === 'goal'
    ? "SUM(e.verdict NOT IN ('bot','crawler'))"
    : "SUM(e.verdict NOT IN ('bot','crawler') AND e.event='pageview')";

  const visitKeySql: Record<string, string> = {
    page: 'entry', entry_page: 'entry', exit_page: 'exit',
    source: "COALESCE(source,'(direct)')",
    channel: "COALESCE(channel,'(unknown)')",
    referrer: "COALESCE(NULLIF(referrer,''),'(none)')",
    utm_campaign: 'campaign', utm_medium: 'medium',
    country: "COALESCE(country,'(unknown)')",
    device: "COALESCE(device,'(unknown)')",
  };
  const includeVisits = Object.hasOwn(visitKeySql, dim);
  const vk = visitKeySql[dim];

  const rows = await db.prepare(`
    WITH ${leadSql ? `lead_raw AS MATERIALIZED (${leadSql}),` : ''}
    uv AS (
      SELECT key, COUNT(DISTINCT visitor_id) AS uv FROM (
        SELECT u.key, u.visitor_id FROM dash_dim_uv u
        WHERE u.site_id=? AND u.dim=? AND u.hour_ts>=? AND u.hour_ts<?
        ${leadSql ? `UNION SELECT e.key, e.visitor_id FROM lead_raw e
          WHERE ${elig} ${extra} AND e.key IS NOT NULL AND e.key<>'' AND e.visitor_id IS NOT NULL AND e.visitor_id<>''` : ''}
      ) GROUP BY key
    ),
    agg AS (
      SELECT key, SUM(pv) AS pv, SUM(events) AS events, SUM(pv_clean) AS pv_clean,
        SUM(sales) AS sales, SUM(total) AS total, SUM(revenue) AS revenue,
        CASE WHEN SUM(CASE WHEN currency IS NULL AND sales>0 THEN 1 ELSE 0 END)>0 THEN NULL
          WHEN COUNT(DISTINCT currency)=1 THEN MAX(currency) END AS currency
      FROM (
        SELECT h.key, h.pageviews AS pv, h.events, h.pv_clean, h.sales, h.revenue AS total, h.revenue_usd AS revenue, h.currency
        FROM dash_dim_hour h
        WHERE h.site_id=? AND h.dim=? AND h.hour_ts>=? AND h.hour_ts<?
        ${leadSql ? `UNION ALL SELECT e.key, ${pvSql}, COUNT(*), ${pvClean}, COUNT(e.revenue), SUM(e.revenue), COALESCE(SUM(e.revenue_usd),0),
            CASE WHEN COUNT(DISTINCT CASE WHEN e.revenue IS NOT NULL THEN UPPER(COALESCE(e.currency,'USD')) END)=1
              THEN MAX(CASE WHEN e.revenue IS NOT NULL THEN UPPER(COALESCE(e.currency,'USD')) END) END
          FROM lead_raw e WHERE ${elig} ${extra} AND e.key IS NOT NULL AND e.key<>''
          GROUP BY e.key` : ''}
      ) GROUP BY key
    ),
    denom AS (
      SELECT COUNT(DISTINCT visitor_id) AS n FROM (
        SELECT visitor_id FROM dash_uv_hour WHERE site_id=? AND hour_ts>=? AND hour_ts<?
        ${leadSql ? `UNION SELECT visitor_id FROM lead_raw e WHERE ${elig} AND e.visitor_id IS NOT NULL AND e.visitor_id<>''` : ''}
      )
    )
    ${includeVisits ? `, visits AS (
      SELECT ${vk} AS key, COUNT(*) AS visits, COUNT(DISTINCT visitor_id) AS visit_uv
      FROM dash_visit WHERE site_id=? AND first<? AND last>=? AND last<? AND ${vk} IS NOT NULL AND ${vk}<>''
      GROUP BY ${vk}
    ), bounce AS (
      SELECT ${vk} AS key, COUNT(*) AS bounce_sessions, SUM(metric_bounce) AS bounces,
        ROUND(AVG(metric_duration)/1000.0) AS visit_duration
      FROM dash_visit WHERE site_id=? AND metric_start>=? AND metric_start<? AND ${vk} IS NOT NULL AND ${vk}<>''
      GROUP BY ${vk}
    )` : ''}
    ${dim === 'page' ? `, page_eng AS (
      SELECT path AS key, SUM(dwell) AS total_duration_ms, ROUND(AVG(dwell)/1000.0) AS time_on_page,
        ROUND(AVG(depth)) AS scroll_depth
      FROM (
        SELECT path, session_id, SUM(dwell) AS dwell, MAX(depth) AS depth FROM (
          SELECT path, session_id, dwell_ms AS dwell, scroll_max AS depth
          FROM dash_engage_hour WHERE site_id=? AND hour_ts>=? AND hour_ts<?
          ${leadSql ? `UNION ALL
          SELECT path, session_id, duration_ms, scroll_depth FROM lead_raw e
          WHERE e.event IN ${ENGAGEMENT} AND e.verdict NOT IN ('bot','crawler')
            AND (e.duration_ms IS NOT NULL OR e.scroll_depth IS NOT NULL)` : ''}
        ) GROUP BY path, session_id
      ) GROUP BY path
    )` : ''}
    ${dim === 'exit_page' ? `, exit_pv AS (
      SELECT key, SUM(views) AS views FROM (
        SELECT key, pageviews AS views FROM dash_dim_hour
        WHERE site_id=? AND dim='page' AND hour_ts>=? AND hour_ts<?
        ${leadSql ? `UNION ALL SELECT path, SUM(e.event='pageview') FROM lead_raw e
          WHERE ${elig} AND e.event='pageview' GROUP BY path` : ''}
      ) GROUP BY key
    )` : ''}
    SELECT a.key, COALESCE(u.uv,0) AS uv, COALESCE(a.pv,0) AS pv, COALESCE(a.events,0) AS events,
      COALESCE(a.pv_clean,0) AS pv_clean, COALESCE(u.uv,0) AS uv_clean,
      COALESCE(a.sales,0) AS sales, a.total, a.currency, COALESCE(a.revenue,0) AS revenue,
      d.n AS denominator, COALESCE(u.uv,0) AS group_denominator
      ${includeVisits ? ', vs.visits, vs.visit_uv, b.bounce_sessions, b.bounces, b.visit_duration' : ''}
      ${dim === 'page' ? ', p.total_duration_ms, p.time_on_page, p.scroll_depth' : ''}
      ${dim === 'exit_page' ? ', x.views AS exit_pageviews' : ''}
    FROM agg a CROSS JOIN denom d
    LEFT JOIN uv u USING(key)
    ${includeVisits ? 'LEFT JOIN visits vs USING(key) LEFT JOIN bounce b USING(key)' : ''}
    ${dim === 'page' ? 'LEFT JOIN page_eng p USING(key)' : ''}
    ${dim === 'exit_page' ? 'LEFT JOIN exit_pv x USING(key)' : ''}
    ORDER BY ${dim === 'entry_page' || dim === 'exit_page' ? 'vs.visit_uv' : 'u.uv'} DESC, a.pv DESC, a.key
    LIMIT ?
  `).bind(
    ...leadBinds,
    siteId, dim, period.startTs, stop,
    siteId, dim, period.startTs, stop,
    siteId, period.startTs, stop,
    ...(includeVisits ? [siteId, stop, period.startTs, lastHi, siteId, period.startTs, stop] : []),
    ...(dim === 'page' ? [siteId, period.startTs, stop] : []),
    ...(dim === 'exit_page' ? [siteId, period.startTs, stop] : []),
    limit,
  ).all<SummaryBreakdownRaw>();
  return rows.results;
}

export const DASH_DIM_UV_LOOKUP_SQL =
  "SELECT key, COUNT(DISTINCT visitor_id) AS uv FROM dash_dim_uv WHERE site_id=? AND dim=? AND hour_ts>=? AND hour_ts<=? GROUP BY key";
