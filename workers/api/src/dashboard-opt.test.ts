import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  canBreakdownFromSessions,
  hasEventLevelFilter,
  LEGACY_TAB_SQL,
  sessionVisitCtes,
} from './dashboard-opt.ts';
import {
  cachedDashboardJson,
  clearDashboardCache,
  dashboardQueryKey,
  peekDashboardCache,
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

  it('keeps entry/exit filters on the session visit CTE', () => {
    const sql = sessionVisitCtes("entry='/pricing'");
    assert.match(sql, /WHERE entry='\/pricing'/);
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
    const one = () => cachedDashboardJson('overview', 'siteA', 'period=today', async () => {
      n += 1;
      return { n };
    });
    assert.deepEqual(await one(), { n: 1 });
    assert.deepEqual(await one(), { n: 1 });
    assert.deepEqual(
      await cachedDashboardJson('overview', 'siteB', 'period=today', async () => ({ n: 99 })),
      { n: 99 },
    );
    assert.equal(n, 1);
    assert.ok(peekDashboardCache('overview', 'siteA', 'period=today'));
    assert.ok(peekDashboardCache('overview', 'siteB', 'period=today'));
  });

  it('does not store a failed compute', async () => {
    await assert.rejects(
      () => cachedDashboardJson('overview', 'siteA', 'period=today', async () => {
        throw new Error('d1 overloaded');
      }),
      /d1 overloaded/,
    );
    assert.equal(peekDashboardCache('overview', 'siteA', 'period=today'), null);
    const ok = await cachedDashboardJson('overview', 'siteA', 'period=today', async () => ({ ok: true }));
    assert.deepEqual(ok, { ok: true });
  });

  it('coalesces in-flight identical reads', async () => {
    let n = 0;
    const compute = () => cachedDashboardJson('breakdown', 's', 'dim=source', async () => {
      n += 1;
      await new Promise((r) => setTimeout(r, 20));
      return { n };
    });
    const [a, b] = await Promise.all([compute(), compute()]);
    assert.deepEqual(a, { n: 1 });
    assert.deepEqual(b, { n: 1 });
    assert.equal(n, 1);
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
