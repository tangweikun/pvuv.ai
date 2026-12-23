import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  canBreakdownFromSessions,
  hasEventLevelFilter,
  LEGACY_TAB_SQL,
  SESSION_VISIT_PAGE_DIMS,
  SESSION_VISIT_PREDICATE,
  sessionVisitCtes,
  sessionVisitPredicate,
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

  it('does not treat entry_page/exit_page as event-level, so the session path still applies them', () => {
    assert.equal(hasEventLevelFilter([{ dim: 'entry_page' }]), false);
    assert.equal(hasEventLevelFilter([{ dim: 'exit_page' }]), false);
    assert.equal(canBreakdownFromSessions('source', [{ dim: 'entry_page' }]), true);
    assert.equal(canBreakdownFromSessions('country', [{ dim: 'exit_page' }]), true);
    assert.equal(canBreakdownFromSessions('device', [{ dim: 'entry_page' }, { dim: 'source' }]), true);
    assert.equal(SESSION_VISIT_PAGE_DIMS.entry_page, 'entry_page');
    assert.equal(SESSION_VISIT_PAGE_DIMS.exit_page, 'exit_page');
  });

  it('allows source/country/device from sessions only without event filters', () => {
    assert.equal(canBreakdownFromSessions('source', []), true);
    assert.equal(canBreakdownFromSessions('country', [{ dim: 'source' }]), true);
    assert.equal(canBreakdownFromSessions('device', []), true);
    assert.equal(canBreakdownFromSessions('source', [{ dim: 'page' }]), false);
    assert.equal(canBreakdownFromSessions('page', []), false);
    assert.equal(canBreakdownFromSessions('browser', []), false);
  });

  it('builds visit CTEs from sessions without tab reconstruction', () => {
    const sql = sessionVisitCtes('');
    assert.match(sql, /FROM candidates/);
    assert.match(sql, /is_bounce/);
    assert.match(sql, /last_pageview_at/);
    assert.match(sql, /0 AS visit_no/);
    assert.doesNotMatch(sql, /LAG\(/);
    assert.doesNotMatch(sql, /tab_parts/);
  });

  it('excludes bot/crawler and pageview-less sessions from visit aggregates', () => {
    const sql = sessionVisitCtes('');
    assert.match(sql, /verdict NOT IN \('bot','crawler'\)/);
    assert.match(sql, /pageviews > 0/);
    assert.equal(SESSION_VISIT_PREDICATE.includes("verdict NOT IN ('bot','crawler')"), true);
    assert.equal(sessionVisitPredicate('c'), "c.verdict NOT IN ('bot','crawler') AND c.pageviews > 0");
    assert.doesNotMatch(sql, /WHERE\s*$/m);
  });

  it('filters entry/exit on real session columns, not SELECT aliases', () => {
    const sql = sessionVisitCtes("entry_page IN (SELECT value FROM json_each(?))");
    assert.match(sql, /WHERE .*entry_page IN \(SELECT value FROM json_each\(\?\)\)/);
    assert.doesNotMatch(sql, /WHERE entry=/);
    assert.doesNotMatch(sql, /WHERE entry IN/);
    assert.doesNotMatch(sql, /WHERE exit=/);
  });

  it('uses the tab-duration partial index predicate', () => {
    assert.match(LEGACY_TAB_SQL, /visitor_id=session_id/);
    assert.match(LEGACY_TAB_SQL, /last_pageview_at-started_at>\?/);
    assert.match(LEGACY_TAB_SQL, /LIMIT 1/);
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
