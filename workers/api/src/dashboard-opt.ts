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

/** entry/exit live on sessions; the fast path filters the real columns. */
export const SESSION_VISIT_PAGE_DIMS: Record<string, string> = {
  entry_page: 'entry_page',
  exit_page: 'exit_page',
};

/**
 * Visit rows in the legacy path come from `normal`: not bot/crawler, not
 * engagement, not identify. Session-table equivalent: drop bot/crawler
 * verdicts, and drop sessions that never recorded a pageview (identify-only
 * and engagement-only leave pageviews at 0).
 */
export const SESSION_VISIT_PREDICATE =
  "verdict NOT IN ('bot','crawler') AND pageviews > 0";

export function sessionVisitPredicate(alias = ''): string {
  const col = alias ? `${alias}.` : '';
  return `${col}verdict NOT IN ('bot','crawler') AND ${col}pageviews > 0`;
}

export function hasEventLevelFilter(filters: { dim: string }[]): boolean {
  return filters.some((f) => EVENT_LEVEL_DIMS.has(f.dim));
}

/** True when a breakdown can be grouped from sessions without changing keys. */
export function canBreakdownFromSessions(dim: string, filters: { dim: string }[]): boolean {
  return SESSION_BREAKDOWN_DIMS.has(dim) && !hasEventLevelFilter(filters);
}

/**
 * Visits + bounce/duration from the sessions row, used when the site has no
 * legacy tab-scoped sessions to split. Regular visits are 1:1 with sessions:
 * bounce is sessions.is_bounce, duration is last_pageview_at − started_at.
 * `visitWhere` must use entry_page / exit_page, not SELECT aliases.
 */
export function sessionVisitCtes(visitWhere: string): string {
  const extra = [SESSION_VISIT_PREDICATE, visitWhere].filter(Boolean).join(' AND ');
  return `, visits AS MATERIALIZED (
      SELECT session_id, 0 AS visit_no, started_at AS first,
        COALESCE(last_pageview_at, last_active_at) AS last,
        pageviews AS pv, last_pageview_at AS last_pageview,
        entry_page AS entry, exit_page AS exit
      FROM candidates
      WHERE ${extra}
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
