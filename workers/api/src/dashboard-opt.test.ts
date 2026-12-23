import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  assembleVisit,
  CANDIDATE_LOOKBACK_SQL,
  canBreakdownFromSessions,
  canUseRollupBreakdown,
  eventCountsAsVisit,
  eventScanBindCount,
  eventScanBinds,
  eventScanFrom,
  eventScanWhere,
  eventTableRange,
  hasEventLevelFilter,
  hasVisitPageFilter,
  LEGACY_TAB_SQL,
  rollupPeriodDays,
  sessionCountsAsVisit,
  sessionIndexedEventFrom,
  sessionVisitCtes,
  siteTsEventFrom,
  VISIT_EVENT_PREDICATE,
  visitEventPredicate,
  visitNoExpr,
  visitOverlapsPeriod,
} from './dashboard-opt.ts';
import {
  cachedDashboardJson,
  clearDashboardCache,
  dashboardCacheKind,
  dashboardQueryKey,
  OWNER_BREAKDOWN_FIELDS,
  OWNER_OVERVIEW_FIELDS,
  peekDashboardCache,
  PUBLIC_BREAKDOWN_SOURCE_FIELDS,
  PUBLIC_OVERVIEW_FIELDS,
} from './dashboard-cache.ts';
import { withReadSession } from './d1-session.ts';

describe('event vs session breakdown plans', () => {
  it('treats page/browser/goal as event-level filters', () => {
    assert.equal(hasEventLevelFilter([]), false);
    assert.equal(hasEventLevelFilter([{ dim: 'source' }]), false);
    assert.equal(hasEventLevelFilter([{ dim: 'page' }]), true);
    assert.equal(hasEventLevelFilter([{ dim: 'goal' }]), true);
    assert.equal(hasEventLevelFilter([{ dim: 'browser' }]), true);
  });

  it('falls back when entry_page/exit_page filters would use first-event path instead of first pageview', () => {
    assert.equal(hasEventLevelFilter([{ dim: 'entry_page' }]), false);
    assert.equal(hasVisitPageFilter([{ dim: 'entry_page' }]), true);
    assert.equal(hasVisitPageFilter([{ dim: 'exit_page' }]), true);
    assert.equal(canBreakdownFromSessions('source', [{ dim: 'entry_page' }]), false);
    assert.equal(canBreakdownFromSessions('country', [{ dim: 'exit_page' }]), false);
    assert.equal(canBreakdownFromSessions('device', [{ dim: 'entry_page' }, { dim: 'source' }]), false);
    assert.equal(canBreakdownFromSessions('source', [{ dim: 'utm_campaign' }]), true);
  });

  it('allows source/country/device from sessions only without event filters', () => {
    assert.equal(canBreakdownFromSessions('source', []), true);
    assert.equal(canBreakdownFromSessions('country', [{ dim: 'source' }]), true);
    assert.equal(canBreakdownFromSessions('device', []), true);
    assert.equal(canBreakdownFromSessions('source', [{ dim: 'page' }]), false);
    assert.equal(canBreakdownFromSessions('page', []), false);
    assert.equal(canBreakdownFromSessions('browser', []), false);
  });

  it('uses rollups only for unfiltered page and source', () => {
    assert.equal(canUseRollupBreakdown('page', []), true);
    assert.equal(canUseRollupBreakdown('source', []), true);
    assert.equal(canUseRollupBreakdown('page', [{ dim: 'source' }]), false);
    assert.equal(canUseRollupBreakdown('source', [{ dim: 'page' }]), false);
    assert.equal(canUseRollupBreakdown('country', []), false);
    assert.equal(canUseRollupBreakdown('browser', []), false);
    assert.equal(canUseRollupBreakdown('overview' as string, []), false);
    assert.equal(rollupPeriodDays('2026-12-23', '2026-12-23'), 1);
    assert.equal(rollupPeriodDays('2026-12-22', '2026-12-23'), 2);
  });

  it('builds visit CTEs from ordinary events without tab reconstruction', () => {
    const sql = sessionVisitCtes('');
    assert.match(sql, /FROM raw e/);
    assert.match(sql, /JOIN candidates c/);
    assert.match(sql, /is_bounce/);
    assert.match(sql, /last_pageview_at/);
    assert.match(sql, /0 AS visit_no/);
    assert.doesNotMatch(sql, /LAG\(/);
    assert.doesNotMatch(sql, /tab_parts/);
  });

  it('excludes bot/crawler per event, not by the session verdict or pageviews', () => {
    const sql = sessionVisitCtes('');
    assert.match(sql, /FROM raw e/);
    assert.match(sql, /e\.verdict NOT IN \('bot','crawler'\)/);
    assert.doesNotMatch(sql, /pageviews\s*>\s*0/);
    assert.doesNotMatch(sql, /c\.verdict NOT IN/);
    assert.equal(VISIT_EVENT_PREDICATE.includes("verdict NOT IN ('bot','crawler')"), true);
    assert.equal(VISIT_EVENT_PREDICATE.includes('pageviews'), false);
    assert.equal(
      visitEventPredicate('e'),
      "e.event NOT IN ('page_leave','page_pulse','engagement') AND e.event<>'identify' AND e.verdict NOT IN ('bot','crawler')",
    );
  });

  it('counts a no-pageview ordinary-event session as a visit, like the old normal CTE', () => {
    for (const event of ['form_start', 'form_submit', 'outbound_click', 'play_start', 'board_clear', 'pageview']) {
      assert.equal(eventCountsAsVisit(event, 'clean'), true, event);
      assert.equal(eventCountsAsVisit(event, 'suspect'), true, event);
      assert.equal(eventCountsAsVisit(event, 'bot'), false, event);
      assert.equal(eventCountsAsVisit(event, 'crawler'), false, event);
    }
    assert.equal(eventCountsAsVisit('identify', 'clean'), false);
    assert.equal(eventCountsAsVisit('page_leave', 'clean'), false);
    assert.equal(eventCountsAsVisit('page_pulse', 'clean'), false);
    assert.equal(eventCountsAsVisit('engagement', 'clean'), false);
    assert.equal(sessionCountsAsVisit([{ event: 'form_start', verdict: 'clean' }]), true);
    assert.equal(sessionCountsAsVisit([{ event: 'identify', verdict: 'clean' }]), false);
    assert.equal(sessionCountsAsVisit([{ event: 'page_leave', verdict: 'clean' }]), false);
    assert.equal(sessionCountsAsVisit([
      { event: 'pageview', verdict: 'clean' },
      { event: 'page_pulse', verdict: 'bot' },
    ]), true);
    assert.equal(sessionCountsAsVisit([
      { event: 'form_submit', verdict: 'clean' },
      { event: 'pageview', verdict: 'bot' },
    ]), true);
    const sql = sessionVisitCtes('');
    assert.match(sql, /event<>'identify'/);
    assert.match(sql, /event NOT IN \('page_leave','page_pulse','engagement'\)/);
    assert.doesNotMatch(sql, /pageviews\s*>\s*0/);
  });

  it('builds entry/exit from first/last pageview on raw, then filters those aliases', () => {
    const sql = sessionVisitCtes("entry IN (SELECT value FROM json_each(?))");
    assert.match(sql, /FILTER \(WHERE e\.event='pageview'\)/);
    assert.match(sql, /assembled WHERE entry IN \(SELECT value FROM json_each\(\?\)\)/);
    assert.doesNotMatch(sql, /FROM candidates\s+WHERE/);
    assert.doesNotMatch(sql, /entry_page IN/);
    assert.doesNotMatch(sql, /exit_page IN/);
  });

  it('does not read visit_no from raw when tabs are not split', () => {
    assert.equal(visitNoExpr(false, 'e'), '0');
    assert.equal(visitNoExpr(true, 'e'), 'e.visit_no');
  });

  it('uses the tab-duration partial index predicate', () => {
    assert.match(LEGACY_TAB_SQL, /visitor_id=session_id/);
    assert.match(LEGACY_TAB_SQL, /last_pageview_at-started_at>\?/);
    assert.match(LEGACY_TAB_SQL, /LIMIT 1/);
  });

  it('walks period and session-history by site_id+ts, and keeps the session_id index for tab reconstruction', () => {
    assert.equal(eventScanWhere('session-history'), 't.site_id=? AND t.ts>=? AND t.ts<?');
    assert.equal(eventScanBindCount('session-history'), 3);
    assert.equal(eventScanWhere('period'), 't.site_id=? AND t.ts>=? AND t.ts<?');
    assert.equal(eventScanBindCount('period'), 3);
    assert.equal(eventScanWhere('unbounded'), 't.ts<=?');
    assert.equal(eventScanBindCount('unbounded'), 1);
    assert.deepEqual(
      eventScanBinds('period', { siteId: 's', now: 9, rangeStart: 1, rangeEnd: 5 }),
      ['s', 1, 5],
    );
    assert.deepEqual(
      eventScanBinds('unbounded', { siteId: 's', now: 9, rangeStart: 1, rangeEnd: 5 }),
      [9],
    );
    const siteTs = siteTsEventFrom('events_202612', false);
    assert.match(siteTs, /INDEXED BY idx_ev202612_site_ts/);
    assert.doesNotMatch(siteTs, /candidates/);
    const joined = eventScanFrom('events_202612', 'session-history', true);
    assert.match(joined, /INDEXED BY idx_ev202612_site_ts/);
    assert.match(joined, /INNER JOIN candidates c/);
    assert.doesNotMatch(joined, /idx_ev202612_session/);
    const tabs = eventScanFrom('events_202612', 'unbounded', true);
    assert.equal(tabs, sessionIndexedEventFrom('events_202612'));
    assert.match(tabs, /INDEXED BY idx_ev202612_session/);
    assert.match(CANDIDATE_LOOKBACK_SQL, /MIN\(started_at\)/);
    assert.doesNotMatch(CANDIDATE_LOOKBACK_SQL, /events_/);
    const periodStart = Date.parse('2026-12-23T00:00:00Z');
    const stop = Date.parse('2026-12-24T00:00:00Z');
    const now = Date.parse('2026-12-23T16:00:00Z');
    const started = Date.parse('2026-12-22T23:10:00Z');
    const history = eventTableRange('session-history', { periodStart, stop, now, minStartedAt: started });
    assert.deepEqual(history, { start: started, end: now + 1 });
    assert.ok(history && history.start > 0);
    assert.deepEqual(
      eventTableRange('unbounded', { periodStart, stop, now, minStartedAt: started }),
      { start: 0, end: stop },
    );
    assert.equal(eventTableRange('session-history', { periodStart, stop, now, minStartedAt: null }), null);
  });

  it('keeps first/last, pageviews, and entry for a session that crosses the period start', () => {
    const periodStart = 1_000;
    const periodEnd = 2_000;
    const firstBucketEnd = 1_300;
    const events = [
      { ts: 800, id: 1, event: 'pageview', path: '/home', verdict: 'clean' },
      { ts: 1_100, id: 2, event: 'page_leave', path: '/home', verdict: 'clean' },
      { ts: 1_500, id: 3, event: 'pageview', path: '/pricing', verdict: 'clean' },
    ];
    const visit = assembleVisit(events);
    assert.deepEqual(visit, { first: 800, last: 1_500, pv: 2, entry: '/home', exit: '/pricing' });
    assert.equal(visitOverlapsPeriod(visit!.first, visit!.last, periodStart, periodEnd), true);
    assert.equal(visitOverlapsPeriod(visit!.first, visit!.last, periodStart, firstBucketEnd), true);

    const clipped = assembleVisit(events.filter((e) => e.ts >= periodStart));
    assert.equal(clipped!.first, 1_500);
    assert.equal(clipped!.pv, 1);
    assert.equal(clipped!.entry, '/pricing');
    assert.equal(visitOverlapsPeriod(clipped!.first, clipped!.last, periodStart, firstBucketEnd), false);
  });

  it('counts a visit with only engagement inside the period when ordinary events sit on both sides', () => {
    const periodStart = 1_000;
    const periodEnd = 2_000;
    const events = [
      { ts: 100, id: 1, event: 'pageview', path: '/a', verdict: 'clean' },
      { ts: 1_500, id: 2, event: 'page_leave', path: '/a', verdict: 'clean' },
      { ts: 3_000, id: 3, event: 'pageview', path: '/b', verdict: 'clean' },
    ];
    const visit = assembleVisit(events);
    assert.equal(visit!.first, 100);
    assert.equal(visit!.last, 3_000);
    assert.equal(visit!.entry, '/a');
    assert.equal(visitOverlapsPeriod(visit!.first, visit!.last, periodStart, periodEnd), true);
    assert.equal(assembleVisit(events.filter((e) => e.ts >= periodStart && e.ts < periodEnd)), null);
  });
});

describe('dashboard query cache', () => {
  beforeEach(() => clearDashboardCache());

  it('keys by sorted query params and ignores caller identity', () => {
    const a = dashboardQueryKey('period=today&dim=source');
    const b = dashboardQueryKey('dim=source&period=today');
    assert.equal(a, b);
    assert.equal(a.includes('cookie'), false);
  });

  it('returns computed JSON within TTL and isolates sites', async () => {
    let n = 0;
    const kind = dashboardCacheKind('owner', 'overview');
    const one = () => cachedDashboardJson(kind, 'siteA', 'period=today', async () => {
      n += 1;
      return { n };
    });
    assert.deepEqual(await one(), { n: 1 });
    assert.deepEqual(await one(), { n: 1 });
    assert.deepEqual(
      await cachedDashboardJson(kind, 'siteB', 'period=today', async () => ({ n: 99 })),
      { n: 99 },
    );
    assert.equal(n, 1);
    assert.ok(peekDashboardCache(kind, 'siteA', 'period=today'));
    assert.ok(peekDashboardCache(kind, 'siteB', 'period=today'));
  });

  it('does not store a failed compute', async () => {
    const kind = dashboardCacheKind('owner', 'overview');
    await assert.rejects(
      () => cachedDashboardJson(kind, 'siteA', 'period=today', async () => {
        throw new Error('d1 overloaded');
      }),
      /d1 overloaded/,
    );
    assert.equal(peekDashboardCache(kind, 'siteA', 'period=today'), null);
    const ok = await cachedDashboardJson(kind, 'siteA', 'period=today', async () => ({ ok: true }));
    assert.deepEqual(ok, { ok: true });
  });

  it('coalesces in-flight identical reads', async () => {
    let n = 0;
    const kind = dashboardCacheKind('owner', 'breakdown');
    const compute = () => cachedDashboardJson(kind, 's', 'dim=source', async () => {
      n += 1;
      await new Promise((r) => setTimeout(r, 20));
      return { n };
    });
    const [a, b] = await Promise.all([compute(), compute()]);
    assert.deepEqual(a, { n: 1 });
    assert.deepEqual(b, { n: 1 });
    assert.equal(n, 1);
  });

  it('isolates public vs authenticated cache even with the same query string', async () => {
    const params = 'period=today&dim=source';
    const pub = dashboardCacheKind('public', 'breakdown');
    const owner = dashboardCacheKind('owner', 'breakdown');
    assert.notEqual(pub, owner);
    assert.deepEqual(
      await cachedDashboardJson(pub, 'CK5g7eR2', params, async () => ({ scope: 'public' })),
      { scope: 'public' },
    );
    assert.deepEqual(
      await cachedDashboardJson(owner, 'CK5g7eR2', params, async () => ({ scope: 'owner' })),
      { scope: 'owner' },
    );
    assert.equal(JSON.parse(peekDashboardCache(pub, 'CK5g7eR2', params)!).scope, 'public');
    assert.equal(JSON.parse(peekDashboardCache(owner, 'CK5g7eR2', params)!).scope, 'owner');
  });

  it('keys public and owner routes only by the params each route honors', () => {
    const mixed = 'period=today&dim=source&limit=15&channel=organic&filters=%5B%7B%22dim%22%3A%22page%22%7D%5D&key=x';
    assert.equal(
      dashboardQueryKey(mixed, PUBLIC_OVERVIEW_FIELDS),
      dashboardQueryKey('period=today&filters=ignored', PUBLIC_OVERVIEW_FIELDS),
    );
    assert.equal(dashboardQueryKey(mixed, PUBLIC_OVERVIEW_FIELDS), 'period=today');
    assert.match(dashboardQueryKey(mixed, OWNER_OVERVIEW_FIELDS), /filters=/);
    assert.doesNotMatch(dashboardQueryKey(mixed, OWNER_OVERVIEW_FIELDS), /channel=/);
    assert.match(dashboardQueryKey(mixed, PUBLIC_BREAKDOWN_SOURCE_FIELDS), /channel=organic/);
    assert.doesNotMatch(dashboardQueryKey(mixed, PUBLIC_BREAKDOWN_SOURCE_FIELDS), /filters=/);
    assert.match(dashboardQueryKey(mixed, OWNER_BREAKDOWN_FIELDS), /filters=/);
    assert.doesNotMatch(dashboardQueryKey(mixed, OWNER_BREAKDOWN_FIELDS), /channel=/);
    assert.match(dashboardQueryKey(mixed, OWNER_BREAKDOWN_FIELDS), /key=x/);
  });
});

describe('D1 read session helper', () => {
  it('returns the binding when withSession is missing', () => {
    const db = { prepare() { return null; } } as unknown as D1Database;
    assert.equal(withReadSession(db), db);
  });

  it('opens first-unconstrained and does not wrap writes itself', () => {
    const calls: string[] = [];
    const replica = { tag: 'replica' };
    const db = {
      withSession(constraint: string) {
        calls.push(constraint);
        return replica;
      },
    } as unknown as D1Database;
    assert.equal(withReadSession(db), replica);
    assert.deepEqual(calls, ['first-unconstrained']);
  });
});
