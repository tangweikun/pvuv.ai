/**
 * Hourly dashboard summaries. Unfiltered overview / timeseries / breakdown
 * aggregate in SQL against dash_* (one dimension at a time). Refresh stages
 * the event window once, then derives every dim from that stage.
 *
 * Period UV is COUNT(DISTINCT visitor_id) stored on dash_uv_day / dash_period,
 * never a sum of hourly UVs. Cron: `5 * * * *`. Lag up to ~65 minutes.
 * Each refreshWindow is one local hour (one D1 transaction). Cubes stage into
 * kind+'*' then swap in one transaction. Calendar cards read dash_period /
 * dash_period_dim / dash_site_day / dash_site_hour, not visitor-hour grains.
 * 00:00–00:04 UTC today falls back to live for overview (small). Unfiltered
 * alerts stay on dash_* for today in those minutes when yesterday's last hour
 * exists; uncovered yesterday/7d/30d/custom fall back to the 4689980 path.
 * 7d/30d alert UV is SUM of daily visitors_all (4689980 hybrid). 24h alert
 * PV/UV is yesterday's local day plus today; 24h quality is the rolling
 * [startTs, endTs) hour window. Bounce / top source stay on rolling 24h.
 * Last local hour (:05) prebuilds 7d+/30d+ for the next calendar windows so
 * midnight 7d/30d stay on the right days without scanning dash_visit.
 */

import { monthSuffix, eventsTableName, RESERVED_EVENTS_SQL } from '../../../shared/events';
import { SESSION_MAX_SPAN_MS } from '../../../shared/ids';
import { FLAG, ALL_FLAGS, FAKE_SEARCH_MASK, searchRefDomainSql } from '../../../shared/flags';
import { addDays, dayStr, localDaySpan, localYMD, tzOffsetMs } from '../../../shared/tz';
import { visitEventPredicate } from './dashboard-opt';
import type { Period } from './queries';
import type { ReportBucket, ReportRow } from './plausible-report';

export const HOUR_MS = 3_600_000;
/** Hot window that must be filled before period=today / 24h can leave live scans. */
export const COVER_HOURS = 25;
/** Calendar history for 7d/30d cubes (local days, excluding hours already in COVER).
 *  Preset 30d starts at today-30d 00:00, which is up to 31*24-1 hours before a
 *  late-day `now`, so 30*24 is too short to ever include that window start. */
export const HISTORY_HOURS = 31 * 24;

/** Inclusive start of the 30d cube window (today-30d local midnight). */
export function historyFromTs(now: number, tz: string): number {
  const today = localYMD(now, tz);
  const start = addDays(today.y, today.m0, today.d, -30);
  return localDaySpan(tz, start.y, start.m0, start.d).startTs;
}
/** Closed hours of the current local day, plus previous+current, in one run. */
export const MAX_HOURS_PER_RUN = 24;
/** History/hot-window hours after today is filled. Same cap as today: each
 *  hour is its own D1 transaction, so this is sequential 1h batches, not one
 *  24h write. */
export const MAX_OLDER_HOURS_PER_RUN = 22;
/** One D1 batch rewrites this many local hours (json_each/stage scale). */
export const MAX_HOURS_PER_WINDOW = 1;
export const RETENTION_MS = 40 * 86_400_000;
/** Visitor-hour grains are only needed for rolling 24h DISTINCT. */
export const UV_HOUR_RETENTION_MS = COVER_HOURS * HOUR_MS;
/** After an hour closes, the next :05 cron should rewrite it. Until then (and
 *  a short grace) coverage still serves the in-hour write. Past the grace a
 *  closed hour with updated_at < hour_end is treated as missing. */
export const SETTLE_GRACE_MS = 10 * 60 * 1000;

const ELIGIBLE = visitEventPredicate('e');
const CONVERSION = `e.event NOT IN (${RESERVED_EVENTS_SQL},'engagement')`;
const ENGAGEMENT = "('page_leave','page_pulse','engagement')";

function localDayStartTs(ts: number, tz: string): number {
  const y = localYMD(ts, tz);
  return localDaySpan(tz, y.y, y.m0, y.d).startTs;
}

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
    "SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='dash_alert_source_hour'",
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
  'SELECT hour_ts, visits, visitors, single_page, bounce_n, bounce_sum, duration_n, duration_sum FROM dash_site_hour WHERE site_id=? AND hour_ts>=? AND hour_ts<?';
export const DASH_SESS_MIN_SQL =
  'SELECT MIN(started_at) AS lo FROM sessions INDEXED BY idx_sess_site_last_active WHERE site_id=? AND last_active_at>=? AND last_active_at<? AND started_at<?';
export const DASH_SESS_CANDIDATES_SQL =
  'SELECT * FROM sessions INDEXED BY idx_sess_site_last_active WHERE site_id=? AND last_active_at>=? AND last_active_at<? AND started_at<?';
export const DASH_UV_DAY_FROM_HOUR_SQL =
  'INSERT OR IGNORE INTO dash_uv_day (site_id, day_ts, visitor_id) SELECT site_id, ?, visitor_id FROM dash_uv_hour WHERE site_id=? AND hour_ts=?';
export const DASH_UV_ALL_DAY_FROM_HOUR_SQL =
  'INSERT OR IGNORE INTO dash_uv_all_day (site_id, day_ts, visitor_id) SELECT site_id, ?, visitor_id FROM dash_uv_all_hour WHERE site_id=? AND hour_ts=?';
/** Cron-only: one local hour of sessions.started_at via idx_sess_site. */
export const ALERT_SESS_HOUR_SQL =
  'SELECT COUNT(*) AS sessions_all, COALESCE(SUM(pageviews<=1),0) AS single_page_all FROM sessions INDEXED BY idx_sess_site WHERE site_id=? AND started_at>=? AND started_at<?';
export const ALERT_SOURCE_HOUR_INSERT_SQL =
  'INSERT INTO dash_alert_source_hour (site_id, hour_ts, source, n) SELECT ?, ?, source, COUNT(*) FROM sessions INDEXED BY idx_sess_site WHERE site_id=? AND started_at>=? AND started_at<? AND source IS NOT NULL GROUP BY source';
export const DASH_DIM_UV_DAY_FROM_HOUR_SQL =
  'INSERT OR IGNORE INTO dash_dim_uv_day (site_id, dim, day_ts, key, visitor_id) SELECT site_id, dim, ?, key, visitor_id FROM dash_dim_uv INDEXED BY idx_dash_dim_uv_site_hour WHERE site_id=? AND hour_ts=?';
export const CUBE_KINDS = ['today', 'yesterday', '7d', '30d', '24h'] as const;
export const CUBE_STAGING = (kind: string) => `${kind}*`;
/** Local hours after yesterday ends during which yesterday cubes still rebuild
 *  (session idle + ingest clamp, matching rollup SETTLE_HOURS). */
const YESTERDAY_SETTLE_MS = 3 * HOUR_MS;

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

function walkHours(fromTs: number, toInclusive: number, tz: string, cap = 2000): number[] {
  const out: number[] = [];
  let h = fromTs;
  for (let i = 0; i < cap && h <= toInclusive; i++) {
    out.push(h);
    const end = localHourEnd(h, tz);
    if (end <= h) break;
    h = end;
  }
  return out;
}

export function pickRebuildHours(now: number, tz: string, present: Set<number> | Map<number, number>): number[] {
  const current = localHourStart(now, tz);
  const ymd = localYMD(now, tz);
  const todayStart = localDaySpan(tz, ymd.y, ymd.m0, ymd.d).startTs;
  const window = walkHours(localHourStart(now - COVER_HOURS * HOUR_MS, tz), current, tz);
  const prev = window.filter((x) => x < current).at(-1);
  const must = [prev, current].filter((x): x is number => x != null);
  const missing = window.filter((x) => !must.includes(x) && !isFilled(x, now, tz, present));
  const todayMissing = missing.filter((x) => x >= todayStart);
  const olderHot = missing.filter((x) => x < todayStart);
  if (todayMissing.length || olderHot.length) {
    const extra = todayMissing.length
      ? todayMissing.slice(-(MAX_HOURS_PER_RUN - must.length))
      : olderHot.slice(-MAX_OLDER_HOURS_PER_RUN);
    return [...new Set([...must, ...extra])].sort((a, b) => a - b);
  }
  const histFrom = localHourStart(historyFromTs(now, tz), tz);
  const hist = walkHours(histFrom, window[0]! - 1, tz).filter((x) => !isFilled(x, now, tz, present));
  const extra = hist.slice(-(MAX_HOURS_PER_RUN - must.length));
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

/** One cron may pick many hours; each D1 batch rewrites MAX_HOURS_PER_WINDOW hours. */
export function chunkRefreshRanges(
  hours: number[], tz: string, size = MAX_HOURS_PER_WINDOW,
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

/** True when the bin is one local calendar day (7d/30d day charts). */
export function bucketIsCalendarDay(start: number, end: number, tz: string): boolean {
  if (end <= start) return false;
  const y = localYMD(start, tz);
  const span = localDaySpan(tz, y.y, y.m0, y.d);
  return start === span.startTs && end === span.endTs;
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
  const CHUNK = 40;
  if (typeof db.batch === 'function') {
    for (let i = 0; i < stmts.length; i += CHUNK) await db.batch(stmts.slice(i, i + CHUNK));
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
  const activeHi = to + SESSION_MAX_SPAN_MS;
  const minStarted = await db.prepare(DASH_SESS_MIN_SQL)
    .bind(siteId, from, activeHi, to).first<{ lo: number | null }>();
  const visitFrom = minStarted?.lo ?? from;
  const histHi = Math.min(activeHi, now + 1);
  const visitTables = tablesForSpan(visitFrom, histHi, existing);
  const { sql: hourSql, binds: hourBinds } = hourCase(hours);
  const stmts: D1PreparedStatement[] = [];

  stmts.push(db.prepare('DELETE FROM dash_stage_event WHERE site_id=?').bind(siteId));

  if (eventTables.length) {
    const scan = eventTables.map((table) => `
      SELECT t.site_id, ${hourSql} AS hour_ts, t.id, t.visitor_id, t.session_id, t.ts, t.event, t.path,
             t.verdict, t.duration_ms, t.scroll_depth, t.browser, t.os, t.region, t.city,
             t.utm_source, t.utm_term, t.utm_content, t.ft_source, t.ft_medium, t.ft_campaign,
             t.bot_flags, t.ref_domain, t.revenue_usd, t.revenue, t.currency,
             s.source, s.country, s.device_type, s.channel, s.campaign, s.medium, s.referrer
      ${siteTsFrom(table)}
      JOIN sessions s ON s.site_id=t.site_id AND s.session_id=t.session_id
      WHERE t.site_id=? AND t.ts>=? AND t.ts<?
        AND t.event NOT IN ${ENGAGEMENT}`).join(' UNION ALL ');
    const binds = eventTables.flatMap(() => [...hourBinds, siteId, from, to]);
    stmts.push(db.prepare(`
      INSERT INTO dash_stage_event (
        site_id, hour_ts, id, visitor_id, session_id, ts, event, path, verdict, duration_ms, scroll_depth,
        browser, os, region, city, utm_source, utm_term, utm_content, ft_source, ft_medium, ft_campaign,
        bot_flags, ref_domain, revenue_usd, revenue, currency, source, country, device_type, channel, campaign, medium, referrer
      ) SELECT * FROM (${scan}) x WHERE x.hour_ts IS NOT NULL
    `).bind(...binds));
  }

  stmts.push(db.prepare(`
    DELETE FROM dash_visit WHERE site_id=? AND session_id IN (
      SELECT session_id FROM sessions INDEXED BY idx_sess_site_last_active
      WHERE site_id=? AND last_active_at>=? AND last_active_at<? AND started_at<?
    )
  `).bind(siteId, siteId, from, activeHi, to));

  if (visitTables.length) {
    const hist = visitTables.map((table) => `
      SELECT t.id, t.ts, t.event, t.path, t.verdict, t.session_id,
             c.visitor_id, c.source, c.country, c.device_type, c.channel, c.campaign, c.medium, c.referrer,
             c.started_at, c.last_pageview_at, c.is_bounce
      ${sessionFrom(table)}
      WHERE t.ts>=c.started_at AND t.ts<?`).join(' UNION ALL ');
    stmts.push(db.prepare(`
      WITH c AS MATERIALIZED (
        ${DASH_SESS_CANDIDATES_SQL}
      ), hist AS MATERIALIZED (${hist})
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
    `).bind(siteId, from, activeHi, to, ...visitTables.map(() => histHi), siteId));
  }

  stmts.push(db.prepare('DELETE FROM dash_site_hour WHERE site_id=? AND hour_ts>=? AND hour_ts<=?').bind(siteId, hourLo, hourHi));
  stmts.push(db.prepare('DELETE FROM dash_uv_hour WHERE site_id=? AND hour_ts>=? AND hour_ts<=?').bind(siteId, hourLo, hourHi));
  stmts.push(db.prepare('DELETE FROM dash_uv_all_hour WHERE site_id=? AND hour_ts>=? AND hour_ts<=?').bind(siteId, hourLo, hourHi));
  stmts.push(db.prepare('DELETE FROM dash_engage_hour WHERE site_id=? AND hour_ts>=? AND hour_ts<=?').bind(siteId, hourLo, hourHi));
  stmts.push(db.prepare(DASH_DIM_HOUR_DELETE_SQL).bind(siteId, hourLo, hourHi));
  stmts.push(db.prepare(DASH_DIM_UV_DELETE_SQL).bind(siteId, hourLo, hourHi));
  stmts.push(db.prepare('DELETE FROM dash_flag_hour WHERE site_id=? AND hour_ts>=? AND hour_ts<=?').bind(siteId, hourLo, hourHi));

  stmts.push(db.prepare(`
    INSERT INTO dash_site_hour (site_id, hour_ts, pageviews, events, conversions, revenue_usd, revenue_events,
      clean, suspect, bot, crawler, dc, zero, fake, search_ref, updated_at)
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
      COALESCE(SUM(CASE WHEN e.event='pageview' AND (e.bot_flags & ${FLAG.DATACENTER_ASN}) != 0 THEN 1 ELSE 0 END),0),
      COALESCE(SUM(CASE WHEN e.event='pageview' AND (e.bot_flags & ${FLAG.ZERO_INTERACTION_NO_LEAVE}) != 0 THEN 1 ELSE 0 END),0),
      COALESCE(SUM(CASE WHEN e.event='pageview' AND (e.bot_flags & ${FAKE_SEARCH_MASK}) != 0 THEN 1 ELSE 0 END),0),
      COALESCE(SUM(CASE WHEN e.event='pageview' AND ${searchRefDomainSql('e.ref_domain')} THEN 1 ELSE 0 END),0),
      ?
    FROM dash_stage_event e
    WHERE e.site_id=?
    GROUP BY e.site_id, e.hour_ts
  `).bind(now, siteId));

  stmts.push(db.prepare(`
    INSERT OR IGNORE INTO dash_site_hour (site_id, hour_ts, pageviews, events, conversions, revenue_usd, revenue_events,
      clean, suspect, bot, crawler, dc, zero, fake, search_ref, updated_at)
    SELECT ?, CAST(value AS INTEGER), 0, 0, 0, NULL, 0, 0, 0, 0, 0, 0, 0, 0, 0, ?
    FROM json_each(?)
  `).bind(siteId, now, JSON.stringify(hours.map((h) => h.hour_ts))));

  stmts.push(db.prepare(`
    INSERT INTO dash_flag_hour (site_id, hour_ts, flag, n)
    SELECT e.site_id, e.hour_ts, f.key,
      COALESCE(SUM(e.event='pageview' AND (e.bot_flags & CAST(f.value AS INTEGER)) != 0), 0)
    FROM dash_stage_event e CROSS JOIN json_each(?) f
    WHERE e.site_id=? AND e.event='pageview' AND e.bot_flags != 0
    GROUP BY e.site_id, e.hour_ts, f.key
    HAVING SUM((e.bot_flags & CAST(f.value AS INTEGER)) != 0) > 0
  `).bind(JSON.stringify(Object.fromEntries(ALL_FLAGS.map((n) => [n, FLAG[n]]))), siteId));

  stmts.push(db.prepare(`
    INSERT OR IGNORE INTO dash_uv_hour (site_id, hour_ts, visitor_id)
    SELECT DISTINCT e.site_id, e.hour_ts, e.visitor_id
    FROM dash_stage_event e
    WHERE e.site_id=? AND ${ELIGIBLE} AND e.visitor_id IS NOT NULL AND e.visitor_id<>''
  `).bind(siteId));

  stmts.push(db.prepare(`
    INSERT OR IGNORE INTO dash_uv_all_hour (site_id, hour_ts, visitor_id)
    SELECT DISTINCT e.site_id, e.hour_ts, e.visitor_id
    FROM dash_stage_event e
    WHERE e.site_id=? AND e.event='pageview' AND e.visitor_id IS NOT NULL AND e.visitor_id<>''
  `).bind(siteId));

  if (eventTables.length) {
    const engageScan = eventTables.map((table) => `
      SELECT t.site_id, ${hourSql} AS hour_ts, t.session_id, COALESCE(t.path,'') AS path,
             t.duration_ms AS duration_ms, t.scroll_depth AS scroll_depth
      ${siteTsFrom(table)}
      WHERE t.site_id=? AND t.ts>=? AND t.ts<? AND t.event IN ${ENGAGEMENT}
        AND t.verdict NOT IN ('bot','crawler')
        AND (t.duration_ms IS NOT NULL OR t.scroll_depth IS NOT NULL)`).join(' UNION ALL ');
    stmts.push(db.prepare(`
      INSERT INTO dash_engage_hour (site_id, hour_ts, session_id, path, dwell_ms, scroll_max)
      SELECT site_id, hour_ts, session_id, path, SUM(duration_ms), MAX(scroll_depth)
      FROM (${engageScan}) x WHERE hour_ts IS NOT NULL
      GROUP BY site_id, hour_ts, session_id, path
    `).bind(...eventTables.flatMap(() => [...hourBinds, siteId, from, to])));
  }

  const dimHourCols = 'site_id, dim, hour_ts, key, pageviews, events, conversions, revenue, revenue_usd, currency, sales, pv_clean';
  for (const spec of [...EVENT_DIMS, ...SESSION_DIMS, ...ENTRY_DIMS]) {
    stmts.push(db.prepare(`INSERT INTO dash_dim_hour (${dimHourCols}) ${dimHourSelect(spec)}`).bind(siteId));
  }
  for (const spec of [...EVENT_DIMS, ...SESSION_DIMS, ...ENTRY_DIMS]) {
    stmts.push(db.prepare(`
      INSERT OR IGNORE INTO dash_dim_uv (site_id, dim, hour_ts, key, visitor_id)
      ${dimUvSelect(spec)}
    `).bind(siteId));
  }

  for (const h of hours) {
    const lastHi = Math.min(h.end + SESSION_MAX_SPAN_MS, now + 1);
    stmts.push(db.prepare(`
      UPDATE dash_site_hour SET
        visits=COALESCE((SELECT COUNT(*) FROM dash_visit WHERE site_id=? AND last>=? AND last<? AND first<?),0),
        single_page=COALESCE((SELECT SUM(pv<=1) FROM dash_visit WHERE site_id=? AND last>=? AND last<? AND first<?),0),
        bounce_n=COALESCE((SELECT COUNT(*) FROM dash_visit WHERE site_id=? AND metric_start>=? AND metric_start<?),0),
        bounce_sum=COALESCE((SELECT SUM(metric_bounce) FROM dash_visit WHERE site_id=? AND metric_start>=? AND metric_start<?),0),
        duration_n=COALESCE((SELECT COUNT(metric_duration) FROM dash_visit WHERE site_id=? AND metric_start>=? AND metric_start<?),0),
        duration_sum=(SELECT SUM(metric_duration) FROM dash_visit WHERE site_id=? AND metric_start>=? AND metric_start<?)
      WHERE site_id=? AND hour_ts=?
    `).bind(
      siteId, h.start, lastHi, h.end,
      siteId, h.start, lastHi, h.end,
      siteId, h.start, h.end,
      siteId, h.start, h.end,
      siteId, h.start, h.end,
      siteId, h.start, h.end,
      siteId, h.hour_ts,
    ));
  }

  stmts.push(db.prepare(`
    UPDATE dash_site_hour SET
      visitors=COALESCE((
        SELECT COUNT(*) FROM dash_uv_hour u
        WHERE u.site_id=dash_site_hour.site_id AND u.hour_ts=dash_site_hour.hour_ts
      ),0),
      converted_visitors=COALESCE((
        SELECT COUNT(DISTINCT visitor_id) FROM dash_dim_uv u
        WHERE u.site_id=dash_site_hour.site_id AND u.dim='goal' AND u.hour_ts=dash_site_hour.hour_ts
      ),0),
      engage_n=COALESCE((
        SELECT COUNT(*) FROM (
          SELECT session_id FROM dash_engage_hour e
          WHERE e.site_id=dash_site_hour.site_id AND e.hour_ts=dash_site_hour.hour_ts
            AND e.dwell_ms IS NOT NULL
          GROUP BY session_id
        )
      ),0),
      engage_sum=(
        SELECT SUM(dwell) FROM (
          SELECT session_id, SUM(dwell_ms) AS dwell FROM dash_engage_hour e
          WHERE e.site_id=dash_site_hour.site_id AND e.hour_ts=dash_site_hour.hour_ts
          GROUP BY session_id HAVING SUM(dwell_ms) IS NOT NULL
        )
      ),
      visitors_all=COALESCE((
        SELECT COUNT(*) FROM dash_uv_all_hour u
        WHERE u.site_id=dash_site_hour.site_id AND u.hour_ts=dash_site_hour.hour_ts
      ),0)
    WHERE site_id=? AND hour_ts>=? AND hour_ts<=?
  `).bind(siteId, hourLo, hourHi));

  stmts.push(db.prepare(
    'DELETE FROM dash_alert_source_hour WHERE site_id=? AND hour_ts>=? AND hour_ts<=?',
  ).bind(siteId, hourLo, hourHi));
  for (const h of hours) {
    stmts.push(db.prepare(`
      UPDATE dash_site_hour SET
        sessions_all=COALESCE((
          SELECT COUNT(*) FROM sessions INDEXED BY idx_sess_site
          WHERE site_id=? AND started_at>=? AND started_at<?
        ),0),
        single_page_all=COALESCE((
          SELECT SUM(pageviews<=1) FROM sessions INDEXED BY idx_sess_site
          WHERE site_id=? AND started_at>=? AND started_at<?
        ),0)
      WHERE site_id=? AND hour_ts=?
    `).bind(
      siteId, h.start, h.end,
      siteId, h.start, h.end,
      siteId, h.hour_ts,
    ));
    stmts.push(db.prepare(ALERT_SOURCE_HOUR_INSERT_SQL)
      .bind(siteId, h.hour_ts, siteId, h.start, h.end));
  }

  const uvCutoff = now - UV_HOUR_RETENTION_MS;
  for (const h of hours) {
    const dayTs = localDayStartTs(h.hour_ts, tz);
    if (dayTs < uvCutoff) {
      stmts.push(db.prepare(DASH_UV_DAY_FROM_HOUR_SQL).bind(dayTs, siteId, h.hour_ts));
      stmts.push(db.prepare(DASH_UV_ALL_DAY_FROM_HOUR_SQL).bind(dayTs, siteId, h.hour_ts));
      stmts.push(db.prepare(DASH_DIM_UV_DAY_FROM_HOUR_SQL).bind(dayTs, siteId, h.hour_ts));
    }
  }

  stmts.push(db.prepare('DELETE FROM dash_stage_event WHERE site_id=?').bind(siteId));

  await runBatch(db, stmts);
}

function visitLastHi(stop: number): number {
  return stop + SESSION_MAX_SPAN_MS;
}

async function rebuildRecentDayUv(
  db: D1Database, siteId: string, tz: string, hourTsList: number[], now: number,
): Promise<void> {
  const uvCutoff = now - UV_HOUR_RETENTION_MS;
  const days = [...new Set(hourTsList.map((h) => localDayStartTs(h, tz)))]
    .filter((dayTs) => dayTs >= uvCutoff);
  for (const dayTs of days) {
    const y = localYMD(dayTs, tz);
    const span = localDaySpan(tz, y.y, y.m0, y.d);
    const hi = Math.min(span.endTs, now + 1);
    const hours = hourTsList.filter((h) => h >= span.startTs && h < hi);
    const merge: D1PreparedStatement[] = [];
    for (const hourTs of hours) {
      merge.push(db.prepare(DASH_UV_DAY_FROM_HOUR_SQL).bind(dayTs, siteId, hourTs));
      merge.push(db.prepare(DASH_UV_ALL_DAY_FROM_HOUR_SQL).bind(dayTs, siteId, hourTs));
      merge.push(db.prepare(DASH_DIM_UV_DAY_FROM_HOUR_SQL).bind(dayTs, siteId, hourTs));
    }
    if (merge.length) await runBatch(db, merge);
    const staleDim = await db.prepare(`
      SELECT visitor_id FROM dash_uv_day WHERE site_id=? AND day_ts=?
        AND visitor_id NOT IN (
          SELECT visitor_id FROM dash_uv_hour WHERE site_id=? AND hour_ts>=? AND hour_ts<?
        )
    `).bind(siteId, dayTs, siteId, span.startTs, hi).all<{ visitor_id: string }>();
    if (staleDim.results.length) {
      const ids = staleDim.results.map((r) => r.visitor_id);
      const CHUNK = 40;
      const del: D1PreparedStatement[] = [];
      for (let i = 0; i < ids.length; i += CHUNK) {
        const part = ids.slice(i, i + CHUNK);
        const ph = part.map(() => '?').join(',');
        del.push(db.prepare(
          `DELETE FROM dash_uv_day WHERE site_id=? AND day_ts=? AND visitor_id IN (${ph})`,
        ).bind(siteId, dayTs, ...part));
        del.push(db.prepare(
          `DELETE FROM dash_dim_uv_day INDEXED BY idx_dash_dim_uv_day_vis
           WHERE site_id=? AND day_ts=? AND visitor_id IN (${ph})`,
        ).bind(siteId, dayTs, ...part));
      }
      await runBatch(db, del);
    }
    await deleteStaleUvDay(db, 'dash_uv_all_day', 'dash_uv_all_hour', siteId, dayTs, span.startTs, hi);
  }
}

async function deleteStaleUvDay(
  db: D1Database, dayTable: string, hourTable: string,
  siteId: string, dayTs: number, hourLo: number, hourHi: number,
): Promise<void> {
  const stale = await db.prepare(`
    SELECT visitor_id FROM ${dayTable} WHERE site_id=? AND day_ts=?
      AND visitor_id NOT IN (
        SELECT visitor_id FROM ${hourTable} WHERE site_id=? AND hour_ts>=? AND hour_ts<?
      )
  `).bind(siteId, dayTs, siteId, hourLo, hourHi).all<{ visitor_id: string }>();
  if (!stale.results.length) return;
  const CHUNK = 40;
  const del: D1PreparedStatement[] = [];
  for (let i = 0; i < stale.results.length; i += CHUNK) {
    const part = stale.results.slice(i, i + CHUNK).map((r) => r.visitor_id);
    const ph = part.map(() => '?').join(',');
    del.push(db.prepare(
      `DELETE FROM ${dayTable} WHERE site_id=? AND day_ts=? AND visitor_id IN (${ph})`,
    ).bind(siteId, dayTs, ...part));
  }
  await runBatch(db, del);
}

async function upsertSiteDays(
  db: D1Database, siteId: string, tz: string, hourTsList: number[], now: number,
): Promise<void> {
  const days = [...new Set(hourTsList.map((h) => localDayStartTs(h, tz)))];
  const stmts = days.map((dayTs) => {
    const y = localYMD(dayTs, tz);
    const span = localDaySpan(tz, y.y, y.m0, y.d);
    const dStop = Math.min(span.endTs, now + 1);
    const visHi = visitLastHi(dStop);
    return db.prepare(`
      INSERT OR REPLACE INTO dash_site_day (
        site_id, day_ts, pageviews, events, conversions, revenue_usd, revenue_events,
        clean, suspect, bot, crawler, dc, zero, fake, search_ref,
        visits, single_page, bounce_n, bounce_sum, duration_n, duration_sum,
        visitors, converted_visitors, engage_n, engage_sum,
        visitors_all, sessions_all, single_page_all, updated_at
      )
      SELECT ?, ?,
        COALESCE((SELECT SUM(pageviews) FROM dash_site_hour WHERE site_id=? AND hour_ts>=? AND hour_ts<?),0),
        COALESCE((SELECT SUM(events) FROM dash_site_hour WHERE site_id=? AND hour_ts>=? AND hour_ts<?),0),
        COALESCE((SELECT SUM(conversions) FROM dash_site_hour WHERE site_id=? AND hour_ts>=? AND hour_ts<?),0),
        (SELECT SUM(revenue_usd) FROM dash_site_hour WHERE site_id=? AND hour_ts>=? AND hour_ts<?),
        COALESCE((SELECT SUM(revenue_events) FROM dash_site_hour WHERE site_id=? AND hour_ts>=? AND hour_ts<?),0),
        COALESCE((SELECT SUM(clean) FROM dash_site_hour WHERE site_id=? AND hour_ts>=? AND hour_ts<?),0),
        COALESCE((SELECT SUM(suspect) FROM dash_site_hour WHERE site_id=? AND hour_ts>=? AND hour_ts<?),0),
        COALESCE((SELECT SUM(bot) FROM dash_site_hour WHERE site_id=? AND hour_ts>=? AND hour_ts<?),0),
        COALESCE((SELECT SUM(crawler) FROM dash_site_hour WHERE site_id=? AND hour_ts>=? AND hour_ts<?),0),
        COALESCE((SELECT SUM(dc) FROM dash_site_hour WHERE site_id=? AND hour_ts>=? AND hour_ts<?),0),
        COALESCE((SELECT SUM(zero) FROM dash_site_hour WHERE site_id=? AND hour_ts>=? AND hour_ts<?),0),
        COALESCE((SELECT SUM(fake) FROM dash_site_hour WHERE site_id=? AND hour_ts>=? AND hour_ts<?),0),
        COALESCE((SELECT SUM(search_ref) FROM dash_site_hour WHERE site_id=? AND hour_ts>=? AND hour_ts<?),0),
        COALESCE((SELECT COUNT(*) FROM dash_visit WHERE site_id=? AND last>=? AND last<? AND first<?),0),
        COALESCE((SELECT SUM(pv<=1) FROM dash_visit WHERE site_id=? AND last>=? AND last<? AND first<?),0),
        COALESCE((SELECT COUNT(*) FROM dash_visit WHERE site_id=? AND metric_start>=? AND metric_start<?),0),
        COALESCE((SELECT SUM(metric_bounce) FROM dash_visit WHERE site_id=? AND metric_start>=? AND metric_start<?),0),
        COALESCE((SELECT COUNT(metric_duration) FROM dash_visit WHERE site_id=? AND metric_start>=? AND metric_start<?),0),
        (SELECT SUM(metric_duration) FROM dash_visit WHERE site_id=? AND metric_start>=? AND metric_start<?),
        COALESCE((SELECT COUNT(*) FROM dash_uv_day WHERE site_id=? AND day_ts=?),0),
        COALESCE((SELECT COUNT(DISTINCT visitor_id) FROM dash_dim_uv_day WHERE site_id=? AND dim='goal' AND day_ts=?),0),
        COALESCE((SELECT COUNT(*) FROM (
          SELECT session_id FROM dash_engage_hour
          WHERE site_id=? AND hour_ts>=? AND hour_ts<? AND dwell_ms IS NOT NULL
          GROUP BY session_id
        )),0),
        (SELECT SUM(dwell) FROM (
          SELECT session_id, SUM(dwell_ms) AS dwell FROM dash_engage_hour
          WHERE site_id=? AND hour_ts>=? AND hour_ts<?
          GROUP BY session_id HAVING SUM(dwell_ms) IS NOT NULL
        )),
        COALESCE((SELECT COUNT(*) FROM dash_uv_all_day WHERE site_id=? AND day_ts=?),0),
        COALESCE((SELECT SUM(sessions_all) FROM dash_site_hour WHERE site_id=? AND hour_ts>=? AND hour_ts<?),0),
        COALESCE((SELECT SUM(single_page_all) FROM dash_site_hour WHERE site_id=? AND hour_ts>=? AND hour_ts<?),0),
        ?
    `).bind(
      siteId, span.startTs,
      ...Array.from({ length: 13 }, () => [siteId, span.startTs, dStop]).flat(),
      siteId, span.startTs, visHi, dStop,
      siteId, span.startTs, visHi, dStop,
      siteId, span.startTs, dStop,
      siteId, span.startTs, dStop,
      siteId, span.startTs, dStop,
      siteId, span.startTs, dStop,
      siteId, span.startTs,
      siteId, span.startTs,
      siteId, span.startTs, dStop,
      siteId, span.startTs, dStop,
      siteId, span.startTs,
      siteId, span.startTs, dStop,
      siteId, span.startTs, dStop,
      now,
    );
  });
  const srcStmts = days.flatMap((dayTs) => {
    const y = localYMD(dayTs, tz);
    const span = localDaySpan(tz, y.y, y.m0, y.d);
    const dStop = Math.min(span.endTs, now + 1);
    return [
      db.prepare('DELETE FROM dash_alert_source_day WHERE site_id=? AND day_ts=?')
        .bind(siteId, span.startTs),
      db.prepare(`
        INSERT INTO dash_alert_source_day (site_id, day_ts, source, n)
        SELECT ?, ?, source, SUM(n)
        FROM dash_alert_source_hour
        WHERE site_id=? AND hour_ts>=? AND hour_ts<?
        GROUP BY source
      `).bind(siteId, span.startTs, siteId, span.startTs, dStop),
    ];
  });
  if (stmts.length) await runBatch(db, stmts);
  if (srcStmts.length) await runBatch(db, srcStmts);
}

async function pruneDash(db: D1Database, siteId: string, now: number): Promise<void> {
  const cutoff = now - RETENTION_MS;
  const uvCutoff = now - UV_HOUR_RETENTION_MS;
  await runBatch(db, [
    db.prepare('DELETE FROM dash_site_hour WHERE site_id=? AND hour_ts<?').bind(siteId, cutoff),
    db.prepare('DELETE FROM dash_uv_hour WHERE site_id=? AND hour_ts<?').bind(siteId, uvCutoff),
    db.prepare('DELETE FROM dash_uv_all_hour WHERE site_id=? AND hour_ts<?').bind(siteId, uvCutoff),
    db.prepare(
      'DELETE FROM dash_dim_hour INDEXED BY idx_dash_dim_hour_site_hour WHERE site_id=? AND hour_ts<?',
    ).bind(siteId, cutoff),
    db.prepare(
      'DELETE FROM dash_dim_uv INDEXED BY idx_dash_dim_uv_site_hour WHERE site_id=? AND hour_ts<?',
    ).bind(siteId, uvCutoff),
    db.prepare('DELETE FROM dash_engage_hour WHERE site_id=? AND hour_ts<?').bind(siteId, cutoff),
    db.prepare('DELETE FROM dash_flag_hour WHERE site_id=? AND hour_ts<?').bind(siteId, cutoff),
    db.prepare('DELETE FROM dash_alert_source_hour WHERE site_id=? AND hour_ts<?').bind(siteId, cutoff),
    db.prepare('DELETE FROM dash_alert_source_day WHERE site_id=? AND day_ts<?').bind(siteId, cutoff),
    db.prepare('DELETE FROM dash_visit WHERE site_id=? AND last<?').bind(siteId, cutoff),
    db.prepare('DELETE FROM dash_uv_day WHERE site_id=? AND day_ts<?').bind(siteId, cutoff),
    db.prepare('DELETE FROM dash_uv_all_day WHERE site_id=? AND day_ts<?').bind(siteId, cutoff),
    db.prepare(
      'DELETE FROM dash_dim_uv_day INDEXED BY idx_dash_dim_uv_day_site_day WHERE site_id=? AND day_ts<?',
    ).bind(siteId, cutoff),
    db.prepare('DELETE FROM dash_site_day WHERE site_id=? AND day_ts<?').bind(siteId, cutoff),
    ...CUBE_KINDS.map((kind) =>
      db.prepare('DELETE FROM dash_period_dim WHERE site_id=? AND kind=?').bind(siteId, CUBE_STAGING(kind))),
    ...(['7d+', '30d+'] as const).map((kind) =>
      db.prepare('DELETE FROM dash_period_dim WHERE site_id=? AND kind=?').bind(siteId, CUBE_STAGING(kind))),
  ]);
}

function presetRange(kind: string, now: number, tz: string): {
  startTs: number; endTs: number; stop: number; calendar: boolean;
} | null {
  const today = localYMD(now, tz);
  if (kind === 'today') {
    const s = localDaySpan(tz, today.y, today.m0, today.d);
    return { startTs: s.startTs, endTs: s.endTs, stop: Math.min(s.endTs, now + 1), calendar: true };
  }
  if (kind === 'yesterday') {
    const y = addDays(today.y, today.m0, today.d, -1);
    const s = localDaySpan(tz, y.y, y.m0, y.d);
    return { startTs: s.startTs, endTs: s.endTs, stop: s.endTs, calendar: true };
  }
    if (kind === '7d' || kind === '30d') {
    const n = kind === '7d' ? 7 : 30;
    const start = addDays(today.y, today.m0, today.d, -n);
    const s = localDaySpan(tz, start.y, start.m0, start.d);
    const todaySpan = localDaySpan(tz, today.y, today.m0, today.d);
    return { startTs: s.startTs, endTs: todaySpan.startTs, stop: todaySpan.startTs, calendar: true };
  }
  if (kind === '24h') {
    const startTs = localHourStart(now - 86_400_000, tz);
    return { startTs, endTs: now + 1, stop: now + 1, calendar: false };
  }
  return null;
}

export function cubeWindowMatches(kind: string, cubeStart: number, period: Period): boolean {
  if (kind === '24h') {
    const want = localHourStart(period.startTs, period.tz);
    if (cubeStart === want) return true;
    return cubeStart === localHourStart(Math.max(0, want - 1), period.tz);
  }
  return cubeStart === period.startTs;
}

/** Upcoming 7d/30d cube kind written in the last local hour for the next day. */
export function nextCubeKind(kind: string): '7d+' | '30d+' | null {
  if (kind === '7d') return '7d+';
  if (kind === '30d') return '30d+';
  return null;
}

/** Next 7d is [today-6d, today+1d); next 30d is [today-29d, today+1d). */
export function nextPresetRange(kind: '7d' | '30d', now: number, tz: string): {
  startTs: number; endTs: number; stop: number; calendar: boolean;
} {
  const today = localYMD(now, tz);
  const n = kind === '7d' ? 6 : 29;
  const start = addDays(today.y, today.m0, today.d, -n);
  const tomorrow = addDays(today.y, today.m0, today.d, 1);
  const s = localDaySpan(tz, start.y, start.m0, start.d);
  const end = localDaySpan(tz, tomorrow.y, tomorrow.m0, tomorrow.d);
  return { startTs: s.startTs, endTs: end.startTs, stop: Math.min(end.startTs, now + 1), calendar: true };
}

export function isLastLocalHour(now: number, tz: string): boolean {
  const current = localHourStart(now, tz);
  const today = localYMD(now, tz);
  const tomorrow = addDays(today.y, today.m0, today.d, 1);
  return localHourEnd(current, tz) === localDaySpan(tz, tomorrow.y, tomorrow.m0, tomorrow.d).startTs;
}

/** Exact window only. Yesterday may reuse today's cube when that cube still
 *  holds the day that just ended. 7d/30d may reuse 7d+/30d+ when start_ts
 *  matches. Never a previous-calendar or unbounded stale cube. */
async function lookupPeriodCube<T extends { start_ts?: number }>(
  db: D1Database, siteId: string, kind: string, period: Period, sql: string,
): Promise<{ row: T; kind: string } | null> {
  const cube = await db.prepare(sql).bind(siteId, kind).first<T>();
  if (cube && cubeWindowMatches(kind, cube.start_ts ?? 0, period)) return { row: cube, kind };
  if (kind === 'yesterday') {
    const today = await db.prepare(sql).bind(siteId, 'today').first<T>();
    if (today && today.start_ts === period.startTs) return { row: today, kind: 'today' };
  }
  const upcoming = nextCubeKind(kind);
  if (upcoming) {
    const next = await db.prepare(sql).bind(siteId, upcoming).first<T>();
    if (next && next.start_ts === period.startTs) return { row: next, kind: upcoming };
  }
  return null;
}

export const CUBE_VISIT_DIMS: { dim: string; keySql: string }[] = [
  { dim: 'page', keySql: 'entry' },
  { dim: 'entry_page', keySql: 'entry' },
  { dim: 'exit_page', keySql: 'exit' },
  { dim: 'source', keySql: "COALESCE(source,'(direct)')" },
  { dim: 'channel', keySql: "COALESCE(channel,'(unknown)')" },
  { dim: 'referrer', keySql: "COALESCE(NULLIF(referrer,''),'(none)')" },
  { dim: 'utm_campaign', keySql: 'campaign' },
  { dim: 'utm_medium', keySql: 'medium' },
  { dim: 'country', keySql: "COALESCE(country,'(unknown)')" },
  { dim: 'device', keySql: "COALESCE(device,'(unknown)')" },
];

/** TEXT affinity so SQLite autoindexes MATERIALIZED vis(key)/bnc(key) against
 *  dash_dim_hour.key (TEXT). Bare COALESCE(...) is NONE affinity and nested-scans. */
export function visitKeyExpr(keySql: string): string {
  return `CAST(${keySql} AS TEXT)`;
}

export function cubeVisitJoinSql(keySql: string): string {
  const k = visitKeyExpr(keySql);
  return `
WITH vis AS MATERIALIZED (
  SELECT key, COUNT(*) AS visits, COUNT(DISTINCT visitor_id) AS visit_uv
  FROM (
    SELECT ${k} AS key, visitor_id
    FROM dash_visit WHERE site_id=? AND last>=? AND last<? AND first<?
      AND ${k} IS NOT NULL AND ${k}<>''
  ) GROUP BY key
), bnc AS MATERIALIZED (
  SELECT key, COUNT(*) AS bounce_n, SUM(metric_bounce) AS bounce_sum,
    COUNT(metric_duration) AS duration_n, SUM(metric_duration) AS duration_sum
  FROM (
    SELECT ${k} AS key, metric_bounce, metric_duration
    FROM dash_visit WHERE site_id=? AND metric_start>=? AND metric_start<?
      AND ${k} IS NOT NULL AND ${k}<>''
  ) GROUP BY key
)
SELECT a.key, vis.visits, bnc.bounce_n
FROM (
  SELECT key FROM dash_dim_hour WHERE site_id=? AND dim=? AND hour_ts>=? AND hour_ts<? GROUP BY key
) a
LEFT JOIN vis USING(key)
LEFT JOIN bnc USING(key)`;
}

function cubeGapHours(rebuiltHours: number[], now: number, tz: string): number[] {
  const current = localHourStart(now, tz);
  const prev = localHourStart(current - 1, tz);
  return rebuiltHours.filter((h) => h !== current && h !== prev);
}

async function cubeNeedsRebuild(
  db: D1Database, siteId: string, kind: string, startTs: number, endTs: number,
  rebuiltHours: number[], now: number, tz: string,
): Promise<boolean> {
  const row = await db.prepare(
    'SELECT start_ts, end_ts FROM dash_period WHERE site_id=? AND kind=?',
  ).bind(siteId, kind).first<{ start_ts: number; end_ts: number }>();
  if (!row || row.start_ts !== startTs || row.end_ts !== endTs) return true;
  if (kind === 'today' || kind === '24h') return true;
  if (kind === 'yesterday' && now < endTs + YESTERDAY_SETTLE_MS) return true;
  const gaps = cubeGapHours(rebuiltHours, now, tz);
  return gaps.some((h) => h >= startTs && h < endTs);
}

async function maybeRebuildCube(
  db: D1Database, siteId: string, tz: string, now: number, kind: string,
  range: { startTs: number; endTs: number; stop: number; calendar: boolean },
  rebuiltHours: number[],
): Promise<void> {
    const period: Period = {
      start: '', end: '', startTs: range.startTs, endTs: range.endTs, tz, now,
      subDay: kind === '24h', preset: kind,
    };
    const gapsInWindow = cubeGapHours(rebuiltHours, now, tz)
      .filter((h) => h >= range.startTs && h < range.endTs);
    if ((kind === '30d' || kind === '30d+') && gapsInWindow.length > 4) return;
    if (!await summaryCoverageOk(db, siteId, period, true)) return;
    if (!await cubeNeedsRebuild(db, siteId, kind, range.startTs, range.endTs, rebuiltHours, now, tz)) {
      return;
    }
    const { startTs, stop } = range;
    const visHi = visitLastHi(stop);
    const staging = CUBE_STAGING(kind);
    const uvTable = range.calendar ? 'dash_dim_uv_day' : 'dash_dim_uv';
    const uvCol = range.calendar ? 'day_ts' : 'hour_ts';
    const uvHi = range.calendar ? range.endTs : stop;
    const siteTable = range.calendar ? 'dash_site_day' : 'dash_site_hour';
    const siteCol = range.calendar ? 'day_ts' : 'hour_ts';
    const visTable = range.calendar ? 'dash_uv_day' : 'dash_uv_hour';
    const convTable = range.calendar ? 'dash_dim_uv_day' : 'dash_dim_uv';
    await runBatch(db, [
      db.prepare('DELETE FROM dash_period_dim WHERE site_id=? AND kind=?').bind(siteId, staging),
    ]);
    const dimStmts = ALL_DIMS.map((spec) => {
      const visit = CUBE_VISIT_DIMS.find((d) => d.dim === spec.dim);
      const pageEng = spec.dim === 'page';
      const k = visit ? visitKeyExpr(visit.keySql) : '';
      const visCte = visit ? `WITH vis AS MATERIALIZED (
          SELECT key, COUNT(*) AS visits, COUNT(DISTINCT visitor_id) AS visit_uv
          FROM (
            SELECT ${k} AS key, visitor_id
            FROM dash_visit WHERE site_id=? AND last>=? AND last<? AND first<?
              AND ${k} IS NOT NULL AND ${k}<>''
          ) GROUP BY key
        ), bnc AS MATERIALIZED (
          SELECT key, COUNT(*) AS bounce_n, SUM(metric_bounce) AS bounce_sum,
            COUNT(metric_duration) AS duration_n, SUM(metric_duration) AS duration_sum
          FROM (
            SELECT ${k} AS key, metric_bounce, metric_duration
            FROM dash_visit WHERE site_id=? AND metric_start>=? AND metric_start<?
              AND ${k} IS NOT NULL AND ${k}<>''
          ) GROUP BY key
        ) ` : '';
      return db.prepare(`
        INSERT INTO dash_period_dim (
          site_id, kind, dim, key, uv, pageviews, events, pv_clean, sales, revenue, revenue_usd, currency,
          visits, visit_uv, bounce_n, bounce_sum, duration_n, duration_sum, dwell_sum, dwell_n, scroll_sum, scroll_n
        )
        ${visCte}SELECT ?, ?, ?, a.key, COALESCE(u.uv,0), a.pageviews, a.events, a.pv_clean, a.sales, a.revenue, a.revenue_usd, a.currency,
          ${visit ? 'vis.visits, vis.visit_uv, COALESCE(bnc.bounce_n,0), COALESCE(bnc.bounce_sum,0), COALESCE(bnc.duration_n,0), bnc.duration_sum'
            : 'NULL, NULL, 0, 0, 0, NULL'}, p.dwell_sum, COALESCE(p.dwell_n,0), p.scroll_sum, COALESCE(p.scroll_n,0)
        FROM (
          SELECT key, SUM(pageviews) AS pageviews, SUM(events) AS events, SUM(pv_clean) AS pv_clean,
            SUM(sales) AS sales, SUM(revenue) AS revenue, SUM(revenue_usd) AS revenue_usd,
            CASE WHEN SUM(CASE WHEN currency IS NULL AND sales>0 THEN 1 ELSE 0 END)>0 THEN NULL
              WHEN COUNT(DISTINCT currency)=1 THEN MAX(currency) END AS currency
          FROM dash_dim_hour WHERE site_id=? AND dim=? AND hour_ts>=? AND hour_ts<?
          GROUP BY key
        ) a
        LEFT JOIN (
          SELECT key, COUNT(DISTINCT visitor_id) AS uv FROM ${uvTable}
          WHERE site_id=? AND dim=? AND ${uvCol}>=? AND ${uvCol}<?
          GROUP BY key
        ) u USING(key)
        ${visit ? 'LEFT JOIN vis USING(key) LEFT JOIN bnc USING(key)' : ''}
        LEFT JOIN (
          ${pageEng ? `
          SELECT path AS key, SUM(dwell) AS dwell_sum, COUNT(dwell) AS dwell_n,
            SUM(depth) AS scroll_sum, COUNT(depth) AS scroll_n
          FROM (
            SELECT path, session_id, SUM(dwell_ms) AS dwell, MAX(scroll_max) AS depth
            FROM dash_engage_hour WHERE site_id=? AND hour_ts>=? AND hour_ts<?
            GROUP BY path, session_id
          ) GROUP BY path
          ` : `SELECT NULL AS key, NULL AS dwell_sum, 0 AS dwell_n, NULL AS scroll_sum, 0 AS scroll_n WHERE 0`}
        ) p USING(key)
      `).bind(
        ...(visit ? [siteId, startTs, visHi, stop, siteId, startTs, stop] : []),
        siteId, staging, spec.dim, siteId, spec.dim, startTs, stop,
        siteId, spec.dim, startTs, uvHi,
        ...(pageEng ? [siteId, startTs, stop] : []),
      );
    });
    if (kind === '7d' || kind === '30d' || kind === '7d+' || kind === '30d+') {
      for (const stmt of dimStmts) await runBatch(db, [stmt]);
    } else {
      await runBatch(db, dimStmts);
    }
    await runBatch(db, [
      db.prepare(`
        INSERT OR REPLACE INTO dash_period (
          site_id, kind, start_ts, end_ts, pageviews, events, conversions, revenue_usd, revenue_events,
          clean, suspect, bot, crawler, visits, single_page, bounce_n, bounce_sum, duration_n, duration_sum,
          visitors, converted_visitors, engage_n, engage_sum,
          dc, zero, fake, search_ref, visitors_all, sessions_all, single_page_all,
          alert_source, alert_source_n, updated_at
        )
        SELECT ?, ?, ?, ?,
          COALESCE(d.pageviews,0), COALESCE(d.events,0), COALESCE(d.conversions,0), d.revenue_usd,
          COALESCE(d.revenue_events,0), COALESCE(d.clean,0), COALESCE(d.suspect,0), COALESCE(d.bot,0),
          COALESCE(d.crawler,0),
          COALESCE((SELECT COUNT(*) FROM dash_visit WHERE site_id=? AND last>=? AND last<? AND first<?),0),
          COALESCE((SELECT SUM(pv<=1) FROM dash_visit WHERE site_id=? AND last>=? AND last<? AND first<?),0),
          COALESCE((SELECT COUNT(*) FROM dash_visit WHERE site_id=? AND metric_start>=? AND metric_start<?),0),
          COALESCE((SELECT SUM(metric_bounce) FROM dash_visit WHERE site_id=? AND metric_start>=? AND metric_start<?),0),
          COALESCE((SELECT COUNT(metric_duration) FROM dash_visit WHERE site_id=? AND metric_start>=? AND metric_start<?),0),
          (SELECT SUM(metric_duration) FROM dash_visit WHERE site_id=? AND metric_start>=? AND metric_start<?),
          COALESCE((SELECT COUNT(DISTINCT visitor_id) FROM ${visTable} WHERE site_id=? AND ${uvCol}>=? AND ${uvCol}<?),0),
          COALESCE((SELECT COUNT(DISTINCT visitor_id) FROM ${convTable} WHERE site_id=? AND dim='goal' AND ${uvCol}>=? AND ${uvCol}<?),0),
          COALESCE((SELECT COUNT(*) FROM (
            SELECT session_id FROM dash_engage_hour
            WHERE site_id=? AND hour_ts>=? AND hour_ts<? AND dwell_ms IS NOT NULL
            GROUP BY session_id
          )),0),
          (SELECT SUM(dwell) FROM (
            SELECT session_id, SUM(dwell_ms) AS dwell FROM dash_engage_hour
            WHERE site_id=? AND hour_ts>=? AND hour_ts<?
            GROUP BY session_id HAVING SUM(dwell_ms) IS NOT NULL
          )),
          COALESCE(d.dc,0), COALESCE(d.zero,0), COALESCE(d.fake,0), COALESCE(d.search_ref,0),
          ${range.calendar
            ? `COALESCE((SELECT SUM(visitors_all) FROM dash_site_day WHERE site_id=? AND day_ts>=? AND day_ts<?),0)`
            : `COALESCE((SELECT COUNT(DISTINCT visitor_id) FROM dash_uv_all_hour WHERE site_id=? AND hour_ts>=? AND hour_ts<?),0)`},
          COALESCE((SELECT SUM(sessions_all) FROM ${siteTable} WHERE site_id=? AND ${siteCol}>=? AND ${siteCol}<?),0),
          COALESCE((SELECT SUM(single_page_all) FROM ${siteTable} WHERE site_id=? AND ${siteCol}>=? AND ${siteCol}<?),0),
          (SELECT source FROM (
            SELECT source, SUM(n) AS n FROM ${range.calendar ? 'dash_alert_source_day' : 'dash_alert_source_hour'}
            WHERE site_id=? AND ${range.calendar ? 'day_ts' : 'hour_ts'}>=? AND ${range.calendar ? 'day_ts' : 'hour_ts'}<?
            GROUP BY source ORDER BY n DESC LIMIT 1
          )),
          COALESCE((SELECT n FROM (
            SELECT SUM(n) AS n FROM ${range.calendar ? 'dash_alert_source_day' : 'dash_alert_source_hour'}
            WHERE site_id=? AND ${range.calendar ? 'day_ts' : 'hour_ts'}>=? AND ${range.calendar ? 'day_ts' : 'hour_ts'}<?
            GROUP BY source ORDER BY n DESC LIMIT 1
          )),0),
          ?
        FROM (
          SELECT SUM(pageviews) AS pageviews, SUM(events) AS events, SUM(conversions) AS conversions,
            SUM(revenue_usd) AS revenue_usd, SUM(revenue_events) AS revenue_events,
            SUM(clean) AS clean, SUM(suspect) AS suspect, SUM(bot) AS bot, SUM(crawler) AS crawler,
            SUM(dc) AS dc, SUM(zero) AS zero, SUM(fake) AS fake, SUM(search_ref) AS search_ref
          FROM ${siteTable} WHERE site_id=? AND ${siteCol}>=? AND ${siteCol}<?
        ) d
      `).bind(
        siteId, kind, startTs, range.endTs,
        siteId, startTs, visHi, stop,
        siteId, startTs, visHi, stop,
        siteId, startTs, stop,
        siteId, startTs, stop,
        siteId, startTs, stop,
        siteId, startTs, stop,
        siteId, startTs, uvHi,
        siteId, startTs, uvHi,
        siteId, startTs, stop,
        siteId, startTs, stop,
        siteId, startTs, uvHi,
        siteId, startTs, uvHi,
        siteId, startTs, uvHi,
        siteId, startTs, uvHi,
        siteId, startTs, uvHi,
        now,
        siteId, startTs, uvHi,
      ),
      db.prepare('DELETE FROM dash_period_dim WHERE site_id=? AND kind=?').bind(siteId, kind),
      db.prepare('UPDATE dash_period_dim SET kind=? WHERE site_id=? AND kind=?').bind(kind, siteId, staging),
    ]);
}

async function rebuildCubes(
  db: D1Database, siteId: string, tz: string, now: number, rebuiltHours: number[],
): Promise<void> {
  for (const kind of CUBE_KINDS) {
    const range = presetRange(kind, now, tz);
    if (!range) continue;
    await maybeRebuildCube(db, siteId, tz, now, kind, range, rebuiltHours);
  }
  if (!isLastLocalHour(now, tz)) return;
  for (const base of ['7d', '30d'] as const) {
    const kind = nextCubeKind(base)!;
    await maybeRebuildCube(db, siteId, tz, now, kind, nextPresetRange(base, now, tz), rebuiltHours);
  }
}

export async function refreshSiteDashSummary(
  db: D1Database, siteId: string, tz: string, now: number, existing?: Set<string>,
): Promise<{ hours: number[]; more: boolean } | null> {
  if (!await dashTablesReady(db)) return null;
  const tablesSet = existing ?? await existingEventTables(db);
  const coverFrom = localHourStart(now - COVER_HOURS * HOUR_MS, tz);
  const histFrom = localHourStart(historyFromTs(now, tz), tz);
  const present = await presentHours(db, siteId, histFrom, now + 1);
  const hours = pickRebuildHours(now, tz, present);
  for (const range of chunkRefreshRanges(hours, tz)) {
    await refreshWindow(db, siteId, tz, range.from, range.to, now, tablesSet);
  }
  await rebuildRecentDayUv(db, siteId, tz, hours, now);
  await upsertSiteDays(db, siteId, tz, hours, now);
  await rebuildCubes(db, siteId, tz, now, hours);
  await pruneDash(db, siteId, now);
  const after = await presentHours(db, siteId, coverFrom, now + 1);
  const stillHot = pickRebuildHours(now, tz, after).filter((h) =>
    h >= coverFrom && !hourIsSettled(h, after.get(h), now, tz) && h !== localHourStart(now, tz),
  );
  return { hours, more: stillHot.length > 0 };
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

/** True when this period's dash_* hours (or cube) cover the window. One hour
 *  row is not enough: uncovered yesterday/7d/30d/custom must fall back to
 *  4689980. Today 00:00–00:04 may stay on summaries if yesterday's last hour
 *  exists (empty today vs a few live minutes). */
async function dashSummaryReadable(db: D1Database, siteId: string, period: Period): Promise<boolean> {
  if (!await dashTablesReady(db)) return false;
  if (await summaryCoverageOk(db, siteId, period)) return true;
  if (period.preset !== 'today') return false;
  const todayStart = localDayStartTs(period.now, period.tz);
  if (period.now < todayStart || period.now - todayStart >= 5 * 60_000) return false;
  const yLast = localHourStart(Math.max(0, todayStart - 1), period.tz);
  const row = await db.prepare(
    'SELECT 1 AS ok FROM dash_site_hour WHERE site_id=? AND hour_ts=?',
  ).bind(siteId, yLast).first<{ ok: number }>();
  return !!row;
}

/** Calendar-day span 4689980 siteAggHybrid uses for alert PV/UV (yesterday's
 *  full local day + today when the period includes today; not a rolling 24h). */
export function alertHybridDayRange(period: Period): { lo: number; hi: number } {
  const startY = localYMD(period.startTs, period.tz);
  const lo = localDaySpan(period.tz, startY.y, startY.m0, startY.d).startTs;
  const t = localYMD(period.now, period.tz);
  const todayStr = dayStr(t.y, t.m0, t.d);
  const includesToday = period.start <= todayStr && todayStr <= period.end;
  if (includesToday) {
    return { lo, hi: localDaySpan(period.tz, t.y, t.m0, t.d).endTs };
  }
  return { lo, hi: period.endTs };
}

export async function summaryCoverageOk(
  db: D1Database, siteId: string, period: Period, skipCube = false,
): Promise<boolean> {
  if (!await dashTablesReady(db)) return false;
  const stop = Math.min(period.endTs, period.now + 1);
  if (stop <= period.startTs) return false;
  const kind = period.preset && (CUBE_KINDS as readonly string[]).includes(period.preset)
    ? period.preset : null;
  if (kind && !skipCube) {
    const found = await lookupPeriodCube(
      db, siteId, kind, period,
      'SELECT start_ts FROM dash_period WHERE site_id=? AND kind=?',
    );
    if (found) return true;
  }
  const need = coverageHours(period.startTs, stop, period.now, period.tz);
  if (!need.length) {
    const current = localHourStart(period.now, period.tz);
    if (current < period.startTs || current >= stop) return false;
    const row = await db.prepare(
      'SELECT updated_at FROM dash_site_hour WHERE site_id=? AND hour_ts=?',
    ).bind(siteId, current).first<{ updated_at: number | null }>();
    return !!row && hourIsSettled(current, row.updated_at ?? 0, period.now, period.tz);
  }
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

function mapPeriodToRow(row: {
  visits: number; visitors: number; pageviews: number; events: number;
  bounce_n: number; bounce_sum: number; duration_n: number; duration_sum: number | null;
  single_page: number; clean: number; suspect: number; bot: number; crawler: number;
  conversions: number; revenue_usd: number | null; revenue_events: number;
  converted_visitors: number; engage_n: number; engage_sum: number | null;
}): ReportRow {
  return {
    ...emptyRow(0),
    visits: row.visits,
    visitors: row.visitors,
    pageviews: row.pageviews,
    events: row.events,
    bounce_rate: row.bounce_n > 0 ? Math.round(row.bounce_sum * 1e4 / row.bounce_n) / 1e4 : null,
    visit_duration_ms: row.duration_n > 0 && row.duration_sum != null
      ? Math.trunc(row.duration_sum / row.duration_n) : null,
    views_per_visit: row.visits > 0 ? Math.round(row.pageviews * 100 / row.visits) / 100 : null,
    single_page_rate: row.visits > 0 ? row.single_page / row.visits : null,
    clean: row.clean, suspect: row.suspect, bot: row.bot, crawler: row.crawler,
    avg_duration_ms: row.engage_n > 0 && row.engage_sum != null
      ? Math.round(row.engage_sum / row.engage_n) : null,
    conversions: row.conversions,
    revenue: row.revenue_usd ?? 0,
    converted_visitors: row.converted_visitors,
    revenue_events: row.revenue_events,
    total_revenue: row.revenue_usd ?? null,
  };
}

export async function metricsFromSummary(
  db: D1Database, siteId: string, period: Period, buckets: ReportBucket[], metric?: string,
): Promise<ReportRow[] | null> {
  // Calendar hour/day/period cubes store every KPI on one row, so `metric`
  // does not change which tables are read (unlike the live path).
  void metric;
  if (!buckets.length || minuteBuckets(buckets)) return null;
  if (!await summaryCoverageOk(db, siteId, period)) return null;
  const kind = period.preset && (CUBE_KINDS as readonly string[]).includes(period.preset)
    ? period.preset : null;
  if (kind && buckets.length === 1) {
    const found = await lookupPeriodCube<Parameters<typeof mapPeriodToRow>[0] & { start_ts?: number }>(
      db, siteId, kind, period,
      'SELECT * FROM dash_period WHERE site_id=? AND kind=?',
    );
    if (found) return [mapPeriodToRow(found.row)];
    // Midnight window shift: do not scan dash_visit / dash_uv_day for 7d/30d.
    if (kind === 'yesterday' || kind === '7d' || kind === '30d') return null;
  }
  const stop = Math.min(period.endTs, period.now + 1);
  const active = buckets.filter((b) => b.start < stop);
  const allDays = !period.subDay && active.length > 0
    && active.every((b) => bucketIsCalendarDay(b.start, b.end, period.tz));
  if (!period.subDay && active.length === 1) {
    const b = active[0]!;
    const z = Math.min(b.end, stop);
    const visHi = visitLastHi(z);
    const row = await db.prepare(`
      SELECT
        COALESCE((SELECT COUNT(*) FROM dash_visit WHERE site_id=? AND last>=? AND last<? AND first<?),0) AS visits,
        COALESCE((SELECT COUNT(DISTINCT visitor_id) FROM dash_uv_day WHERE site_id=? AND day_ts>=? AND day_ts<?),0) AS visitors,
        COALESCE(d.pageviews,0) AS pageviews, COALESCE(d.events,0) AS events,
        COALESCE((SELECT COUNT(*) FROM dash_visit WHERE site_id=? AND metric_start>=? AND metric_start<?),0) AS bounce_n,
        COALESCE((SELECT SUM(metric_bounce) FROM dash_visit WHERE site_id=? AND metric_start>=? AND metric_start<?),0) AS bounce_sum,
        COALESCE((SELECT COUNT(metric_duration) FROM dash_visit WHERE site_id=? AND metric_start>=? AND metric_start<?),0) AS duration_n,
        (SELECT SUM(metric_duration) FROM dash_visit WHERE site_id=? AND metric_start>=? AND metric_start<?) AS duration_sum,
        COALESCE((SELECT SUM(pv<=1) FROM dash_visit WHERE site_id=? AND last>=? AND last<? AND first<?),0) AS single_page,
        COALESCE(d.clean,0) AS clean, COALESCE(d.suspect,0) AS suspect,
        COALESCE(d.bot,0) AS bot, COALESCE(d.crawler,0) AS crawler,
        COALESCE(d.conversions,0) AS conversions, d.revenue_usd, COALESCE(d.revenue_events,0) AS revenue_events,
        COALESCE((SELECT COUNT(DISTINCT visitor_id) FROM dash_dim_uv_day WHERE site_id=? AND dim='goal' AND day_ts>=? AND day_ts<?),0) AS converted_visitors,
        COALESCE((SELECT COUNT(*) FROM (
          SELECT session_id FROM dash_engage_hour WHERE site_id=? AND hour_ts>=? AND hour_ts<? AND dwell_ms IS NOT NULL
          GROUP BY session_id
        )),0) AS engage_n,
        (SELECT SUM(dwell) FROM (
          SELECT session_id, SUM(dwell_ms) AS dwell FROM dash_engage_hour
          WHERE site_id=? AND hour_ts>=? AND hour_ts<?
          GROUP BY session_id HAVING SUM(dwell_ms) IS NOT NULL
        )) AS engage_sum
      FROM (
        SELECT SUM(pageviews) AS pageviews, SUM(events) AS events, SUM(conversions) AS conversions,
          SUM(revenue_usd) AS revenue_usd, SUM(revenue_events) AS revenue_events,
          SUM(clean) AS clean, SUM(suspect) AS suspect, SUM(bot) AS bot, SUM(crawler) AS crawler
        FROM dash_site_day WHERE site_id=? AND day_ts>=? AND day_ts<?
      ) d
    `).bind(
      siteId, b.start, visHi, z,
      siteId, b.start, z,
      siteId, b.start, z,
      siteId, b.start, z,
      siteId, b.start, z,
      siteId, b.start, z,
      siteId, b.start, visHi, z,
      siteId, b.start, z,
      siteId, b.start, z,
      siteId, b.start, z,
      siteId, b.start, z,
    ).first<Parameters<typeof mapPeriodToRow>[0]>();
    if (!row) return [emptyRow(0)];
    return [{ ...mapPeriodToRow(row), slot: 0 }];
  }
  if (allDays) {
    const result = await db.prepare(`
      WITH bins AS MATERIALIZED (
        SELECT CAST(key AS INTEGER) AS slot, CAST(value AS INTEGER) AS a
        FROM json_each(?)
      )
      SELECT b.slot, COALESCE(d.visits,0) AS visits, COALESCE(d.visitors,0) AS visitors,
        COALESCE(d.pageviews,0) AS pageviews, COALESCE(d.events,0) AS events,
        COALESCE(d.bounce_n,0) AS bounce_n, COALESCE(d.bounce_sum,0) AS bounce_sum,
        COALESCE(d.duration_n,0) AS duration_n, d.duration_sum, COALESCE(d.single_page,0) AS single_page,
        COALESCE(d.clean,0) AS clean, COALESCE(d.suspect,0) AS suspect,
        COALESCE(d.bot,0) AS bot, COALESCE(d.crawler,0) AS crawler,
        COALESCE(d.conversions,0) AS conversions, d.revenue_usd, COALESCE(d.revenue_events,0) AS revenue_events,
        COALESCE(d.converted_visitors,0) AS converted_visitors, COALESCE(d.engage_n,0) AS engage_n, d.engage_sum
      FROM bins b
      LEFT JOIN dash_site_day d ON d.site_id=? AND d.day_ts=b.a
    `).bind(JSON.stringify(buckets.map((b) => b.start)), siteId)
      .all<Parameters<typeof mapPeriodToRow>[0] & { slot: number }>();
    const bySlot = new Map(result.results.map((r) => [Number(r.slot), r]));
    return buckets.map((b, i) => {
      if (b.start >= stop) return emptyRow(i);
      const r = bySlot.get(i);
      if (!r) return emptyRow(i);
      return { ...mapPeriodToRow(r), slot: i };
    });
  }
  const allHours = active.length > 0
    && active.every((b) => bucketIsSingleHour(b.start, Math.min(b.end, stop), period.tz));
  if (allHours) {
    const result = await db.prepare(`
      WITH bins AS MATERIALIZED (
        SELECT CAST(key AS INTEGER) AS slot, CAST(value AS INTEGER) AS a
        FROM json_each(?)
      )
      SELECT b.slot, COALESCE(h.visits,0) AS visits, COALESCE(h.visitors,0) AS visitors,
        COALESCE(h.pageviews,0) AS pageviews, COALESCE(h.events,0) AS events,
        COALESCE(h.bounce_n,0) AS bounce_n, COALESCE(h.bounce_sum,0) AS bounce_sum,
        COALESCE(h.duration_n,0) AS duration_n, h.duration_sum, COALESCE(h.single_page,0) AS single_page,
        COALESCE(h.clean,0) AS clean, COALESCE(h.suspect,0) AS suspect,
        COALESCE(h.bot,0) AS bot, COALESCE(h.crawler,0) AS crawler,
        COALESCE(h.conversions,0) AS conversions, h.revenue_usd, COALESCE(h.revenue_events,0) AS revenue_events,
        COALESCE(h.converted_visitors,0) AS converted_visitors, COALESCE(h.engage_n,0) AS engage_n, h.engage_sum
      FROM bins b
      LEFT JOIN dash_site_hour h ON h.site_id=? AND h.hour_ts=b.a
    `).bind(JSON.stringify(buckets.map((b) => b.start)), siteId)
      .all<Parameters<typeof mapPeriodToRow>[0] & { slot: number }>();
    const bySlot = new Map(result.results.map((r) => [Number(r.slot), r]));
    return buckets.map((b, i) => {
      if (b.start >= stop) return emptyRow(i);
      const r = bySlot.get(i);
      if (!r) return emptyRow(i);
      return { ...mapPeriodToRow(r), slot: i };
    });
  }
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
          CASE WHEN h.duration_n>0 THEN CAST(h.duration_sum*1.0/h.duration_n AS INTEGER) END AS visit_duration_ms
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
      SELECT slot, visitors FROM (
        SELECT b.slot, h.visitors AS visitors
        FROM bins b JOIN dash_site_hour h ON h.site_id=? AND h.hour_ts=b.a
        WHERE b.singleHour
        ${anyMulti || leadSql ? `UNION ALL
        SELECT slot, COUNT(DISTINCT visitor_id) AS visitors FROM (
          SELECT b.slot, u.visitor_id FROM bins b
            JOIN dash_uv_hour u ON u.site_id=? AND u.hour_ts>=b.a AND u.hour_ts<b.z
          WHERE NOT b.singleHour
          ${leadSql ? `UNION SELECT b.slot, e.visitor_id FROM bins b JOIN lead_raw e ON e.ts>=b.a AND e.ts<b.z
            WHERE NOT b.singleHour AND ${elig} AND e.visitor_id IS NOT NULL AND e.visitor_id<>''` : ''}
        ) x GROUP BY slot` : ''}
      )
    ) u USING(slot)
    LEFT JOIN (
      SELECT slot, converted_visitors FROM (
        SELECT b.slot, h.converted_visitors AS converted_visitors
        FROM bins b JOIN dash_site_hour h ON h.site_id=? AND h.hour_ts=b.a
        WHERE b.singleHour
        ${anyMulti || leadSql ? `UNION ALL
        SELECT slot, COUNT(DISTINCT visitor_id) AS converted_visitors FROM (
          SELECT b.slot, u.visitor_id FROM bins b
            JOIN dash_dim_uv u ON u.site_id=? AND u.dim='goal' AND u.hour_ts>=b.a AND u.hour_ts<b.z
          WHERE NOT b.singleHour
          ${leadSql ? `UNION SELECT b.slot, e.visitor_id FROM bins b JOIN lead_raw e ON e.ts>=b.a AND e.ts<b.z
            WHERE NOT b.singleHour AND ${elig} AND ${CONVERSION}` : ''}
        ) x GROUP BY slot` : ''}
      )
    ) c USING(slot)
    LEFT JOIN (
      SELECT slot, avg_duration_ms FROM (
        SELECT b.slot,
          CASE WHEN h.engage_n>0 THEN ROUND(h.engage_sum*1.0/h.engage_n) END AS avg_duration_ms
        FROM bins b JOIN dash_site_hour h ON h.site_id=? AND h.hour_ts=b.a
        WHERE b.singleHour
        ${anyMulti || leadSql ? `UNION ALL
        SELECT slot, ROUND(AVG(dwell)) AS avg_duration_ms FROM (
          SELECT slot, session_id, SUM(dwell) AS dwell FROM (
            SELECT b.slot, e.session_id, e.dwell_ms AS dwell
            FROM bins b JOIN dash_engage_hour e ON e.site_id=? AND e.hour_ts>=b.a AND e.hour_ts<b.z
            WHERE NOT b.singleHour
            ${leadSql ? `UNION ALL
            SELECT b.slot, e.session_id, e.duration_ms
            FROM bins b JOIN lead_raw e ON e.ts>=b.a AND e.ts<b.z
            WHERE NOT b.singleHour AND e.event IN ${ENGAGEMENT} AND e.verdict NOT IN ('bot','crawler')
              AND (e.duration_ms IS NOT NULL OR e.scroll_depth IS NOT NULL)` : ''}
          ) GROUP BY slot, session_id
          HAVING SUM(dwell) IS NOT NULL
        ) GROUP BY slot` : ''}
      )
    ) g USING(slot)
    ORDER BY b.slot
  `).bind(
    JSON.stringify(binPayload),
    ...leadBinds,
    ...(anyMulti ? [siteId, visLastLo, visLastHi, visFirstHi] : []),
    siteId, siteId, siteId,
    siteId, ...(anyMulti || leadSql ? [siteId] : []),
    siteId, ...(anyMulti || leadSql ? [siteId] : []),
    siteId, ...(anyMulti || leadSql ? [siteId] : []),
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
  const kind = period.preset && (CUBE_KINDS as readonly string[]).includes(period.preset)
    ? period.preset : null;
  if (kind && (!period.subDay || kind === '24h')) {
    const found = await lookupPeriodCube<{ visitors: number; start_ts?: number }>(
      db, siteId, kind, period,
      'SELECT visitors, start_ts FROM dash_period WHERE site_id=? AND kind=?',
    );
    if (found) {
      const rows = await db.prepare(`
        SELECT d.key, d.uv, d.pageviews AS pv, d.events, d.pv_clean, d.uv AS uv_clean,
          d.sales, d.revenue AS total, d.currency, COALESCE(d.revenue_usd, d.revenue) AS revenue,
          ? AS denominator, d.uv AS group_denominator,
          d.visits, d.visit_uv, d.bounce_n AS bounce_sessions, d.bounce_sum AS bounces,
          CASE WHEN d.duration_n>0 THEN ROUND(d.duration_sum*1.0/d.duration_n/1000.0) END AS visit_duration,
          d.dwell_sum AS total_duration_ms,
          CASE WHEN d.dwell_n>0 THEN ROUND(d.dwell_sum/d.dwell_n/1000.0) END AS time_on_page,
          CASE WHEN d.scroll_n>0 THEN ROUND(d.scroll_sum*1.0/d.scroll_n) END AS scroll_depth
          ${dim === 'exit_page' ? ', p.pageviews AS exit_pageviews' : ''}
        FROM dash_period_dim d
        ${dim === 'exit_page' ? `LEFT JOIN dash_period_dim p
          ON p.site_id=d.site_id AND p.kind=d.kind AND p.dim='page' AND p.key=d.key` : ''}
        WHERE d.site_id=? AND d.kind=? AND d.dim=?
        ORDER BY ${dim === 'entry_page' || dim === 'exit_page' ? 'd.visit_uv' : 'd.uv'} DESC, d.pageviews DESC, d.key
        LIMIT ?
      `).bind(found.row.visitors, siteId, found.kind, dim, limit).all<SummaryBreakdownRaw>();
      return rows.results;
    }
    if (kind === 'yesterday' || kind === '7d' || kind === '30d') return null;
  }
  const spec = dimLiveSpec(dim);
  if (!spec) return null;
  const stop = Math.min(period.endTs, period.now + 1);
  const lastHi = stop + SESSION_MAX_SPAN_MS;
  const cal = !period.subDay;
  const uvGrain = cal ? 'dash_dim_uv_day' : 'dash_dim_uv';
  const uvCol = cal ? 'day_ts' : 'hour_ts';
  const denomGrain = cal ? 'dash_uv_day' : 'dash_uv_hour';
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
        SELECT u.key, u.visitor_id FROM ${uvGrain} u
        WHERE u.site_id=? AND u.dim=? AND u.${uvCol}>=? AND u.${uvCol}<?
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
        SELECT visitor_id FROM ${denomGrain} WHERE site_id=? AND ${uvCol}>=? AND ${uvCol}<?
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

export type QualitySummary = {
  totals: { clean: number; suspect: number; bot: number; crawler: number };
  daily: Array<Record<string, unknown>>;
  flags: Record<string, number>;
};

export async function qualityFromSummary(
  db: D1Database, siteId: string, period: Period,
): Promise<QualitySummary | null> {
  if (!await dashSummaryReadable(db, siteId, period)) return null;
  const stop = Math.min(period.endTs, period.now + 1);
  // Calendar cards use dash_site_day. Rolling 24h must use dash_site_hour over
  // [period.startTs, stop) — not alertHybridDayRange (yesterday 00:00 through
  // today, up to ~47h). Flags follow the same grain window.
  const cal = !period.subDay;
  const grain = cal ? 'dash_site_day' : 'dash_site_hour';
  const col = cal ? 'day_ts' : 'hour_ts';
  const totals = await db.prepare(`
    SELECT COALESCE(SUM(clean),0) AS clean, COALESCE(SUM(suspect),0) AS suspect,
           COALESCE(SUM(bot),0) AS bot, COALESCE(SUM(crawler),0) AS crawler
    FROM ${grain} WHERE site_id=? AND ${col}>=? AND ${col}<?
  `).bind(siteId, period.startTs, stop).first<QualitySummary['totals']>();
  const dailyRows = await db.prepare(`
    SELECT ${col} AS ts, COALESCE(SUM(clean+suspect+bot+crawler),0) AS pv, COALESCE(SUM(bot),0) AS bot_count,
           COALESCE(SUM(suspect),0) AS suspect_count, COALESCE(SUM(crawler),0) AS crawler_count,
           COALESCE(SUM(clean),0) AS clean_count
    FROM ${grain} WHERE site_id=? AND ${col}>=? AND ${col}<?
    GROUP BY ${col} ORDER BY ${col}
  `).bind(siteId, period.startTs, stop).all<{
    ts: number; pv: number; bot_count: number; suspect_count: number;
    crawler_count: number; clean_count: number;
  }>();
  const byDay = new Map<string, Record<string, unknown>>();
  for (const r of dailyRows.results) {
    const y = localYMD(r.ts, period.tz);
    const day = dayStr(y.y, y.m0, y.d);
    const cur = byDay.get(day);
    if (!cur) {
      byDay.set(day, {
        day, pv: r.pv, bot_count: r.bot_count, suspect_count: r.suspect_count,
        crawler_count: r.crawler_count, clean_count: r.clean_count,
      });
    } else {
      cur.pv = (cur.pv as number) + r.pv;
      cur.bot_count = (cur.bot_count as number) + r.bot_count;
      cur.suspect_count = (cur.suspect_count as number) + r.suspect_count;
      cur.crawler_count = (cur.crawler_count as number) + r.crawler_count;
      cur.clean_count = (cur.clean_count as number) + r.clean_count;
    }
  }
  const flagRows = await db.prepare(`
    SELECT flag, SUM(n) AS n FROM dash_flag_hour
    WHERE site_id=? AND hour_ts>=? AND hour_ts<?
    GROUP BY flag
  `).bind(siteId, period.startTs, stop).all<{ flag: string; n: number }>();
  const flags: Record<string, number> = {};
  for (const n of ALL_FLAGS) flags[n] = 0;
  for (const r of flagRows.results) flags[r.flag] = r.n;
  return { totals: totals ?? { clean: 0, suspect: 0, bot: 0, crawler: 0 }, daily: [...byDay.values()], flags };
}

export type AlertSummaryStats = {
  pv: number; uv: number; sessions: number;
  suspect_count: number; bot_count: number;
  dc: number; zero: number; fake: number; search_ref: number;
  bounce_rate_single: number | null;
  top_source: { key: string; n: number } | null;
};

export const ALERT_PERIOD_SQL =
  `SELECT start_ts, COALESCE(clean+suspect+bot+crawler,0) AS pv, COALESCE(visitors_all,0) AS uv,
          COALESCE(sessions_all,0) AS sessions, COALESCE(single_page_all,0) AS single_page_all,
          CASE WHEN COALESCE(sessions_all,0)>0 THEN ROUND(single_page_all*1.0/sessions_all, 4) END AS bounce_rate_single,
          COALESCE(suspect,0) AS suspect_count, COALESCE(bot,0) AS bot_count,
          COALESCE(dc,0) AS dc, COALESCE(zero,0) AS zero, COALESCE(fake,0) AS fake,
          COALESCE(search_ref,0) AS search_ref, alert_source, COALESCE(alert_source_n,0) AS alert_source_n
   FROM dash_period WHERE site_id=? AND kind=?`;
export const ALERT_DAY_SQL =
  `SELECT COALESCE(SUM(clean+suspect+bot+crawler),0) AS pv, COALESCE(SUM(visitors_all),0) AS uv,
          COALESCE(SUM(sessions_all),0) AS sessions, COALESCE(SUM(single_page_all),0) AS single_page_all,
          CASE WHEN COALESCE(SUM(sessions_all),0)>0 THEN ROUND(SUM(single_page_all)*1.0/SUM(sessions_all), 4) END AS bounce_rate_single,
          COALESCE(SUM(suspect),0) AS suspect_count, COALESCE(SUM(bot),0) AS bot_count,
          COALESCE(SUM(dc),0) AS dc, COALESCE(SUM(zero),0) AS zero,
          COALESCE(SUM(fake),0) AS fake, COALESCE(SUM(search_ref),0) AS search_ref
   FROM dash_site_day WHERE site_id=? AND day_ts>=? AND day_ts<?`;
export const ALERT_HOUR_SQL =
  `SELECT COALESCE(SUM(clean+suspect+bot+crawler),0) AS pv, COALESCE(SUM(visitors_all),0) AS uv,
          COALESCE(SUM(sessions_all),0) AS sessions, COALESCE(SUM(single_page_all),0) AS single_page_all,
          CASE WHEN COALESCE(SUM(sessions_all),0)>0 THEN ROUND(SUM(single_page_all)*1.0/SUM(sessions_all), 4) END AS bounce_rate_single,
          COALESCE(SUM(suspect),0) AS suspect_count, COALESCE(SUM(bot),0) AS bot_count,
          COALESCE(SUM(dc),0) AS dc, COALESCE(SUM(zero),0) AS zero,
          COALESCE(SUM(fake),0) AS fake, COALESCE(SUM(search_ref),0) AS search_ref
   FROM dash_site_hour WHERE site_id=? AND hour_ts>=? AND hour_ts<?`;
/** 24h bounce / session count: hour window, never SUM of hourly visitors_all. */
export const ALERT_HOUR_SESS_SQL =
  `SELECT COALESCE(SUM(sessions_all),0) AS sessions, COALESCE(SUM(single_page_all),0) AS single_page_all,
          CASE WHEN COALESCE(SUM(sessions_all),0)>0 THEN ROUND(SUM(single_page_all)*1.0/SUM(sessions_all), 4) END AS bounce_rate_single
   FROM dash_site_hour WHERE site_id=? AND hour_ts>=? AND hour_ts<?`;
export const ALERT_SOURCE_DAY_SQL =
  'SELECT source AS key, SUM(n) AS n FROM dash_alert_source_day WHERE site_id=? AND day_ts>=? AND day_ts<? GROUP BY source ORDER BY n DESC LIMIT 1';
export const ALERT_SOURCE_HOUR_SQL =
  'SELECT source AS key, SUM(n) AS n FROM dash_alert_source_hour WHERE site_id=? AND hour_ts>=? AND hour_ts<? GROUP BY source ORDER BY n DESC LIMIT 1';

type AlertAggRow = {
  pv: number; uv: number; sessions: number; bounce_rate_single: number | null;
  suspect_count: number; bot_count: number;
  dc: number; zero: number; fake: number; search_ref: number;
  alert_source?: string | null; alert_source_n?: number; start_ts?: number;
};

function toAlertStats(
  row: AlertAggRow, top?: { key: string; n: number } | null,
): AlertSummaryStats {
  const fromCube = top === undefined
    && row.alert_source != null && (row.alert_source_n ?? 0) > 0;
  return {
    pv: row.pv, uv: row.uv, sessions: row.sessions,
    suspect_count: row.suspect_count, bot_count: row.bot_count,
    dc: row.dc, zero: row.zero, fake: row.fake, search_ref: row.search_ref,
    bounce_rate_single: row.bounce_rate_single,
    top_source: top !== undefined
      ? (top ?? null)
      : (fromCube ? { key: row.alert_source!, n: row.alert_source_n! } : null),
  };
}

export async function alertStatsFromSummary(
  db: D1Database, siteId: string, period: Period,
): Promise<AlertSummaryStats | null> {
  if (!await dashSummaryReadable(db, siteId, period)) return null;
  const kind = period.preset && (CUBE_KINDS as readonly string[]).includes(period.preset)
    ? period.preset : null;
  // 24h: 4689980 siteAggHybrid sums yesterday's full local day + today for
  // PV/UV/flags, and sessionAgg uses the rolling 24h for bounce / top source.
  // Do not use the hour-aligned 24h cube for those alert fields.
  if (period.subDay) {
    const days = alertHybridDayRange(period);
    const hybrid: Period = {
      start: period.start, end: period.end,
      startTs: days.lo, endTs: days.hi, tz: period.tz, now: period.now,
    };
    if (!await summaryCoverageOk(db, siteId, hybrid, true)) return null;
    return alertStats24h(db, siteId, period);
  }
  if (kind) {
    const found = await lookupPeriodCube<AlertAggRow>(db, siteId, kind, period, ALERT_PERIOD_SQL);
    if (found) return toAlertStats(found.row);
  }
  const days = alertHybridDayRange(period);
  const agg = await db.prepare(ALERT_DAY_SQL)
    .bind(siteId, days.lo, days.hi).first<AlertAggRow>();
  const top = await db.prepare(ALERT_SOURCE_DAY_SQL)
    .bind(siteId, days.lo, days.hi).first<{ key: string; n: number }>();
  if (!agg) return null;
  return toAlertStats(agg, top);
}

async function alertStats24h(
  db: D1Database, siteId: string, period: Period,
): Promise<AlertSummaryStats | null> {
  const days = alertHybridDayRange(period);
  const agg = await db.prepare(ALERT_DAY_SQL)
    .bind(siteId, days.lo, days.hi).first<AlertAggRow>();
  const stop = Math.min(period.endTs, period.now + 1);
  const hourLo = localHourStart(period.startTs, period.tz);
  const sess = await db.prepare(ALERT_HOUR_SESS_SQL)
    .bind(siteId, hourLo, stop).first<{ sessions: number; bounce_rate_single: number | null }>();
  const top = await db.prepare(ALERT_SOURCE_HOUR_SQL)
    .bind(siteId, hourLo, stop).first<{ key: string; n: number }>();
  if (!agg) return null;
  return toAlertStats({
    ...agg,
    sessions: sess?.sessions ?? 0,
    bounce_rate_single: sess?.bounce_rate_single ?? null,
  }, top);
}
