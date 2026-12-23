/**
 * Fast-path helpers for dashboard reports. Pure so they can be unit-tested
 * without D1. Metric definitions stay in plausible-report.ts; this file only
 * decides *which* plan to use and the session-visit CTE shape.
 */


/** Dims stored on events, not on sessions — these force the event scan. */
export const EVENT_LEVEL_DIMS = new Set([
  'page', 'browser', 'os', 'region', 'city',
  'utm_source', 'utm_term', 'utm_content',
  'ft_source', 'ft_medium', 'ft_campaign',
  'goal',
]);

/** Source/country/device-style dims whose grouping key lives on sessions. */
export const SESSION_BREAKDOWN_DIMS = new Set([
  'source', 'channel', 'referrer', 'country', 'device',
  'utm_campaign', 'utm_medium',
]);

/**
 * Same cut as the `normal` CTE in plausible-report.ts: not engagement, not
 * identify, not bot/crawler. pageviews is not part of this test — form_start,
 * outbound_click, and other ordinary events still make a visit.
 */
export const VISIT_ENGAGEMENT_EVENTS = "('page_leave','page_pulse','engagement')";

export const VISIT_EVENT_PREDICATE =
  `event NOT IN ${VISIT_ENGAGEMENT_EVENTS} AND event<>'identify' AND verdict NOT IN ('bot','crawler')`;

export function visitEventPredicate(alias = ''): string {
  const col = alias ? `${alias}.` : '';
  return `${col}event NOT IN ${VISIT_ENGAGEMENT_EVENTS} AND ${col}event<>'identify' AND ${col}verdict NOT IN ('bot','crawler')`;
}

const ENGAGEMENT_EVENT_SET = new Set(['page_leave', 'page_pulse', 'engagement']);

/** True when this event would enter the old `normal` CTE and therefore a visit. */
export function eventCountsAsVisit(event: string, verdict: string): boolean {
  return !ENGAGEMENT_EVENT_SET.has(event) && event !== 'identify'
    && verdict !== 'bot' && verdict !== 'crawler';
}

/** A session is a visit if any of its events would have entered `normal`. */
export function sessionCountsAsVisit(events: { event: string; verdict: string }[]): boolean {
  return events.some((e) => eventCountsAsVisit(e.event, e.verdict));
}

export function hasEventLevelFilter(filters: { dim: string }[]): boolean {
  return filters.some((f) => EVENT_LEVEL_DIMS.has(f.dim));
}

export function hasVisitPageFilter(filters: { dim: string }[]): boolean {
  return filters.some((f) => f.dim === 'entry_page' || f.dim === 'exit_page');
}

/**
 * True when a breakdown can be grouped from sessions without changing keys.
 * entry_page / exit_page filters fall back: sessions.entry_page is the first
 * event's path, while the old visit entry is the first pageview. The report
 * path rebuilds those from events.
 */
export function canBreakdownFromSessions(dim: string, filters: { dim: string }[]): boolean {
  return SESSION_BREAKDOWN_DIMS.has(dim) && !hasEventLevelFilter(filters) && !hasVisitPageFilter(filters);
}

/**
 * How far back to read events for candidate sessions.
 * - unbounded: leftover tab reconstruction (session_id index, all months)
 * - session-history: overlapping sessions from MIN(started_at) through now,
 *   walked once via idx_ev*_site_ts and filtered with session_id IN (candidates).
 *   Do not cap lookback at SESSION_MAX_SPAN_MS: that drops ordinary events of
 *   sessions that started earlier and stayed active.
 * - period: in-period events via idx_ev*_site_ts, still restricted to
 *   candidates so D1 cannot nested-loop the time range (and so the denominator
 *   cannot include events whose session is not a candidate).
 *
 * Do not INNER JOIN candidates onto a site_ts INDEXED BY scan. Without
 * sqlite_stat1, D1 can put candidates outer and re-run the whole time-range
 * search once per session. Restricting with IN (SELECT session_id FROM
 * candidates) keeps one range scan. Event-level breakdowns must not JOIN
 * candidates onto eligible either — that is the same nested loop. The
 * session_id index stays off this path: it is only (session_id) and reads
 * each session's full history first. Unfiltered cards read dash_* summaries.
 */
export type EventScanWindow = 'unbounded' | 'session-history' | 'period';

export function eventScanWhere(window: EventScanWindow, restrictToCandidates = false): string {
  if (window === 'unbounded') return 't.ts<=?';
  const range = 't.site_id=? AND t.ts>=? AND t.ts<?';
  return restrictToCandidates
    ? `${range} AND t.session_id IN (SELECT session_id FROM candidates)`
    : range;
}

export function eventScanBindCount(window: EventScanWindow): number {
  return window === 'unbounded' ? 1 : 3;
}

export function eventScanBinds(
  window: EventScanWindow,
  args: { siteId: string; now: number; rangeStart: number; rangeEnd: number },
): unknown[] {
  if (window === 'unbounded') return [args.now];
  return [args.siteId, args.rangeStart, args.rangeEnd];
}

/** Months to UNION for a scan. session-history starts at MIN(candidates.started_at), not 0. */
export function eventTableRange(
  window: EventScanWindow,
  args: { periodStart: number; stop: number; now: number; minStartedAt: number | null },
): { start: number; end: number } | null {
  if (window === 'unbounded') return { start: 0, end: args.stop };
  if (window === 'period') return { start: args.periodStart, end: args.stop };
  if (args.minStartedAt == null) return null;
  return {
    start: args.minStartedAt,
    end: args.now + 1,
  };
}

export const CANDIDATE_LOOKBACK_SQL =
  'SELECT MIN(started_at) AS lo FROM sessions INDEXED BY idx_sess_site_last_active WHERE site_id=? AND last_active_at>=? AND last_active_at<? AND started_at<?';

/** Tab reconstruction only: probe each candidate via (session_id). */
export function sessionIndexedEventFrom(table: string): string {
  return `FROM candidates c CROSS JOIN ${table} t INDEXED BY idx_ev${table.slice(7)}_session
       ON t.session_id=c.session_id AND t.site_id=c.site_id`;
}

export function siteTsEventFrom(table: string): string {
  return `FROM ${table} t INDEXED BY idx_ev${table.slice(7)}_site_ts`;
}

export function eventScanFrom(table: string, window: EventScanWindow): string {
  if (window === 'unbounded') return sessionIndexedEventFrom(table);
  return siteTsEventFrom(table);
}

export interface VisitEvent {
  ts: number;
  id?: number;
  event: string;
  verdict: string;
  path?: string;
}

/** Assemble one regular (non-tab) visit the way `normal`/`assembled` do. */
export function assembleVisit(events: VisitEvent[]): {
  first: number; last: number; pv: number; entry: string | null; exit: string | null;
} | null {
  const ordinary = events.filter((e) => eventCountsAsVisit(e.event, e.verdict));
  if (!ordinary.length) return null;
  let first = Infinity;
  let last = -Infinity;
  let pv = 0;
  let entry: string | null = null;
  let exit: string | null = null;
  let entryKey = '';
  let exitKey = '';
  for (const e of ordinary) {
    if (e.ts < first) first = e.ts;
    if (e.ts > last) last = e.ts;
    if (e.event !== 'pageview') continue;
    pv += 1;
    const key = `${String(e.ts).padStart(16, '0')}${String(e.id ?? 0).padStart(16, '0')}`;
    if (!entry || key < entryKey) {
      entryKey = key;
      entry = e.path ?? null;
    }
    if (!exit || key > exitKey) {
      exitKey = key;
      exit = e.path ?? null;
    }
  }
  return { first, last, pv, entry, exit };
}

/** Same overlap as `visits.first < bucket.end AND visits.last >= bucket.start`. */
export function visitOverlapsPeriod(first: number, last: number, start: number, end: number): boolean {
  return first < end && last >= start;
}

/**
 * `raw` has no visit_no; the fast path always emits 0 AS visit_no on visits.
 * Do not read e.visit_no from raw — SQLite rejects that alias in WHERE.
 */
export function visitNoExpr(splitTabs: boolean, eventAlias = 'e'): string {
  return splitTabs ? `${eventAlias}.visit_no` : '0';
}

/**
 * Visits from already-materialized `raw`, matching `normal`/`assembled` without
 * tab splitting. Bounce/duration still come from the sessions row.
 * `visitWhere` uses the pageview-based `entry` / `exit` aliases, same as the
 * legacy CTE — not sessions.entry_page / exit_page (first event vs last
 * pageview-or-first-event).
 */
export function sessionVisitCtes(visitWhere: string): string {
  const pred = visitEventPredicate('e');
  const extra = visitWhere ? ` WHERE ${visitWhere}` : '';
  return `, visits AS MATERIALIZED (
      SELECT * FROM (
        SELECT e.session_id, 0 AS visit_no, MIN(e.ts) AS first, MAX(e.ts) AS last,
          SUM(e.event='pageview') AS pv,
          MAX(e.ts) FILTER (WHERE e.event='pageview') AS last_pageview,
          SUBSTR(MIN(printf('%016d%016d',e.ts,e.id)||e.path) FILTER (WHERE e.event='pageview'),33) AS entry,
          SUBSTR(MAX(printf('%016d%016d',e.ts,e.id)||e.path) FILTER (WHERE e.event='pageview'),33) AS exit
        FROM raw e JOIN candidates c USING(session_id)
        WHERE ${pred} AND e.ts>=c.started_at
        GROUP BY e.session_id
      ) assembled${extra}
    ), pvuv_visits AS (
      SELECT v.*,
        c.started_at AS metric_start,
        CASE WHEN c.last_pageview_at IS NOT NULL THEN c.last_pageview_at - c.started_at END AS metric_duration,
        COALESCE(c.is_bounce, 0) = 1 AS metric_bounce
      FROM visits v JOIN candidates c USING(session_id)
    )`;
}

/** Partial index idx_sessions_tab_duration matches this predicate. */
export const LEGACY_TAB_SQL =
  'SELECT 1 AS ok FROM sessions WHERE site_id=? AND visitor_id=session_id AND last_pageview_at IS NOT NULL AND last_pageview_at-started_at>? LIMIT 1';
