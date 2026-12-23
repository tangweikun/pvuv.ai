import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { reportBreakdown, reportBuckets, reportInput, reportMetrics } from './plausible-report.ts';
import type { Filter, Period } from './queries.ts';

const SITE = 'site1';
const T0 = Date.UTC(2026, 11, 23, 0, 0, 0);
const T1 = Date.UTC(2026, 11, 24, 0, 0, 0);
const NOW = Date.UTC(2026, 11, 23, 16, 0, 0);
const PRE = T0 - 50 * 60 * 1000;

const dayPeriod: Period = {
  start: '2026-12-23', end: '2026-12-23', startTs: T0, endTs: T1, tz: 'UTC', now: NOW,
};

function sqliteD1(db: DatabaseSync): D1Database {
  const prepare = (sql: string, values: unknown[] = []) => ({
    bind(...next: unknown[]) {
      return prepare(sql, next.map((v) => (v === undefined ? null : v)));
    },
    async first<T>() {
      const stmt = db.prepare(sql);
      const row = values.length ? stmt.get(...values) : stmt.get();
      return (row ?? null) as T | null;
    },
    async all<T>() {
      const stmt = db.prepare(sql);
      const rows = values.length ? stmt.all(...values) : stmt.all();
      return { results: rows as T[], success: true };
    },
    async run() {
      const stmt = db.prepare(sql);
      if (values.length) stmt.run(...values);
      else stmt.run();
      return { success: true };
    },
  });
  return { prepare: (sql: string) => prepare(sql) } as unknown as D1Database;
}

function seed(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE sites (
      site_id TEXT PRIMARY KEY, name TEXT, owner_id TEXT, allowed_domains TEXT,
      created_at INTEGER, engaged_seconds INTEGER DEFAULT 15
    );
    INSERT INTO sites (site_id, name, owner_id, allowed_domains, created_at)
      VALUES ('${SITE}', 't', 'o', '[]', 1);
    CREATE TABLE sessions (
      session_id TEXT NOT NULL, site_id TEXT NOT NULL, visitor_id TEXT NOT NULL,
      entry_page TEXT, exit_page TEXT, pageviews INTEGER DEFAULT 0,
      is_bounce INTEGER, source TEXT, medium TEXT, campaign TEXT, referrer TEXT,
      country TEXT, device_type TEXT, channel TEXT, verdict TEXT DEFAULT 'clean',
      started_at INTEGER NOT NULL, last_active_at INTEGER NOT NULL, last_pageview_at INTEGER,
      PRIMARY KEY (site_id, session_id)
    );
    CREATE TABLE events_202612 (
      id INTEGER PRIMARY KEY AUTOINCREMENT, site_id TEXT NOT NULL,
      visitor_id TEXT NOT NULL, session_id TEXT NOT NULL, ts INTEGER NOT NULL,
      event TEXT NOT NULL, path TEXT NOT NULL, hostname TEXT,
      duration_ms INTEGER, scroll_depth INTEGER, verdict TEXT DEFAULT 'clean',
      browser TEXT, os TEXT, region TEXT, city TEXT,
      utm_source TEXT, utm_term TEXT, utm_content TEXT,
      ft_source TEXT, ft_medium TEXT, ft_campaign TEXT,
      revenue_usd REAL, revenue REAL, currency TEXT
    );
    CREATE INDEX idx_ev202612_session ON events_202612(session_id);
  `);
  const sess = db.prepare(`
    INSERT INTO sessions (
      session_id, site_id, visitor_id, entry_page, exit_page, pageviews, is_bounce,
      source, channel, started_at, last_active_at, last_pageview_at, verdict
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'clean')
  `);
  const ev = db.prepare(`
    INSERT INTO events_202612 (
      site_id, visitor_id, session_id, ts, event, path, hostname, duration_ms, verdict
    ) VALUES (?, ?, ?, ?, ?, ?, 'ex.com', ?, 'clean')
  `);
  const addEv = (
    sid: string, vid: string, ts: number, event: string, path: string, duration: number | null = null,
  ) => ev.run(SITE, vid, sid, ts, event, path, duration);

  sess.run('s-pre', SITE, 'v-pre', '/pre', '/in', 2, 0, 'google', 'organic', PRE, T0 + 90 * 60 * 1000, T0 + 90 * 60 * 1000);
  addEv('s-pre', 'v-pre', PRE, 'pageview', '/pre');
  addEv('s-pre', 'v-pre', T0 + 10 * 60 * 1000, 'page_leave', '/pre', 8_000);
  addEv('s-pre', 'v-pre', T0 + 90 * 60 * 1000, 'pageview', '/in');

  sess.run('s-land', SITE, 'v-land', '/landing', '/c', 2, 0, 'twitter', 'social', T0 + 2 * 3600_000, T0 + 3 * 3600_000, T0 + 3 * 3600_000);
  addEv('s-land', 'v-land', T0 + 2 * 3600_000, 'pageview', '/landing');
  addEv('s-land', 'v-land', T0 + 3 * 3600_000, 'pageview', '/c');

  sess.run('s-span', SITE, 'v-span', '/a', '/b', 2, 0, 'google', 'organic', T0 - 30 * 60 * 1000, T0 + 90 * 60 * 1000, T0 + 90 * 60 * 1000);
  addEv('s-span', 'v-span', T0 - 30 * 60 * 1000, 'pageview', '/a');
  addEv('s-span', 'v-span', T0 + 20 * 60 * 1000, 'page_leave', '/a', 5_000);
  addEv('s-span', 'v-span', T0 + 90 * 60 * 1000, 'pageview', '/b');
  return db;
}

function filter(dim: string, value: string): Filter {
  return { dim, value };
}

function overview(rows: { slot: number; visits?: number; visitors?: number; pageviews?: number; events?: number }[]) {
  return rows.map((r) => ({
    slot: r.slot,
    visits: r.visits ?? 0,
    visitors: r.visitors ?? 0,
    pageviews: r.pageviews ?? 0,
    events: r.events ?? 0,
  }));
}

function breakdown(rows: { key: string; uv?: number; pv?: number; visits?: number; sessions?: number | null }[]) {
  return rows.map((r) => ({
    key: r.key, uv: r.uv ?? 0, pv: r.pv ?? 0, visits: r.sessions ?? r.visits ?? null,
  }));
}

type LegacyReport = {
  reportMetrics: typeof reportMetrics;
  reportBreakdown: typeof reportBreakdown;
};

let legacy: LegacyReport;
let legacyDir: string;

before(async () => {
  const src = execFileSync('git', ['show', '5e099df:workers/api/src/plausible-report.ts'], { encoding: 'utf8' });
  const rewritten = src
    .replace("from './queries'", "from '/workspace/workers/api/src/queries.ts'")
    .replace("from '../../../shared/ids'", "from '/workspace/shared/ids.ts'")
    .replace("from '../../../shared/events'", "from '/workspace/shared/events.ts'")
    .replace("from '../../../shared/tz'", "from '/workspace/shared/tz.ts'");
  legacyDir = mkdtempSync(join(tmpdir(), 'pvuv-legacy-'));
  const file = join(legacyDir, 'plausible-report-5e099df.ts');
  writeFileSync(file, rewritten);
  legacy = await import(pathToFileURL(file).href) as LegacyReport;
});

after(() => {
  if (legacyDir) rmSync(legacyDir, { recursive: true, force: true });
});

describe('generated report SQL on node:sqlite', () => {
  it('runs overview and breakdowns with entry_page/exit_page filters', async () => {
    const d1 = sqliteD1(seed());
    const buckets = reportBuckets(dayPeriod, 'total');
    const input = await reportInput(d1, SITE, dayPeriod, [filter('entry_page', '/pre')]);
    assert.ok(input);
    assert.match(input.sql, /v\.visit_no=0/);
    assert.doesNotMatch(input.sql, /v\.visit_no=e\.visit_no/);
    assert.doesNotMatch(input.sql, /e\.visit_no/);

    const entryOv = await reportMetrics(d1, SITE, dayPeriod, buckets, [filter('entry_page', '/pre')]);
    assert.equal(overview(entryOv)[0].visits, 1);
    assert.equal(overview(entryOv)[0].pageviews, 1);

    const exitOv = await reportMetrics(d1, SITE, dayPeriod, buckets, [filter('exit_page', '/c')]);
    assert.equal(overview(exitOv)[0].visits, 1);

    const source = await reportBreakdown(d1, SITE, 'source', dayPeriod, 10, [filter('entry_page', '/landing')]);
    assert.deepEqual(breakdown(source), [{ key: 'twitter', uv: 1, pv: 2, visits: 1 }]);

    const entries = await reportBreakdown(d1, SITE, 'entry_page', dayPeriod, 10, []);
    assert.ok(entries.some((r) => r.key === '/pre'));
    const exits = await reportBreakdown(d1, SITE, 'exit_page', dayPeriod, 10, []);
    assert.ok(exits.some((r) => r.key === '/c'));
  });

  it('matches 5e099df for crossing-period visits and entry/exit filters', async () => {
    const d1 = sqliteD1(seed());
    const total = reportBuckets(dayPeriod, 'total');
    const hours = reportBuckets(dayPeriod, 'hour');

    const cases: { name: string; run: (mod: LegacyReport) => Promise<unknown> }[] = [
      {
        name: 'unfiltered overview',
        run: (mod) => mod.reportMetrics(d1, SITE, dayPeriod, total, []),
      },
      {
        name: 'hourly overview',
        run: (mod) => mod.reportMetrics(d1, SITE, dayPeriod, hours, []),
      },
      {
        name: 'overview entry_page=/pre',
        run: (mod) => mod.reportMetrics(d1, SITE, dayPeriod, total, [filter('entry_page', '/pre')]),
      },
      {
        name: 'overview exit_page=/c',
        run: (mod) => mod.reportMetrics(d1, SITE, dayPeriod, total, [filter('exit_page', '/c')]),
      },
      {
        name: 'source breakdown entry_page=/landing',
        run: (mod) => mod.reportBreakdown(d1, SITE, 'source', dayPeriod, 10, [filter('entry_page', '/landing')]),
      },
      {
        name: 'entry_page breakdown',
        run: (mod) => mod.reportBreakdown(d1, SITE, 'entry_page', dayPeriod, 10, []),
      },
      {
        name: 'exit_page breakdown',
        run: (mod) => mod.reportBreakdown(d1, SITE, 'exit_page', dayPeriod, 10, []),
      },
    ];

    const current: LegacyReport = { reportMetrics, reportBreakdown };
    for (const c of cases) {
      const got = await c.run(current);
      const want = await c.run(legacy);
      if (Array.isArray(got) && got[0] && 'slot' in (got[0] as object)) {
        assert.deepEqual(overview(got as Parameters<typeof overview>[0]), overview(want as Parameters<typeof overview>[0]), c.name);
      } else {
        assert.deepEqual(breakdown(got as Parameters<typeof breakdown>[0]), breakdown(want as Parameters<typeof breakdown>[0]), c.name);
      }
    }

    const hourly = overview(await reportMetrics(d1, SITE, dayPeriod, hours, []));
    assert.equal(hourly[0].visits, 2);
  });
});
