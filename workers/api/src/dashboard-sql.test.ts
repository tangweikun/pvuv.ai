import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { reportBreakdown, reportBuckets, reportInput, reportMetrics } from './plausible-report.ts';
import { alerts, parsePeriod, quality, type Filter, type Period } from './queries.ts';
import {
  ALERT_DAY_SQL, ALERT_HOUR_SESS_SQL, ALERT_HOUR_SQL, ALERT_PERIOD_SQL, ALERT_SESS_HOUR_SQL,
  ALERT_SOURCE_DAY_SQL, ALERT_SOURCE_HOUR_SQL, ALERT_SOURCE_HOUR_INSERT_SQL,
  alertHybridDayRange, alertStatsFromSummary,
  bucketIsSingleHour, bucketLeadingPartials, CUBE_STAGING, CUBE_VISIT_DIMS, cubeVisitJoinSql,
  DASH_DIM_HOUR_DELETE_SQL, DASH_DIM_UV_DELETE_SQL,
  DASH_DIM_UV_LOOKUP_SQL, DASH_SESS_MIN_SQL, DASH_SITE_HOUR_RANGE_SQL, DASH_UV_DAY_FROM_HOUR_SQL,
  DASH_VISIT_SPAN_SQL, HOUR_MS, localHourStart, metricsFromSummary, nextCubeKind, pickRebuildHours,
  qualityFromSummary, refreshSiteDashSummary, summaryCoverageOk, visitKeyExpr,
} from './dash-summary.ts';

async function refreshUntilCovered(d1: D1Database, now = NOW) {
  for (let i = 0; i < 20; i++) {
    const r = await refreshSiteDashSummary(d1, SITE, 'UTC', now);
    if (!r || !r.more) return;
  }
}

const SITE = 'site1';
const T0 = Date.UTC(2026, 11, 23, 0, 0, 0);
const T1 = Date.UTC(2026, 11, 24, 0, 0, 0);
const NOW = Date.UTC(2026, 11, 23, 16, 0, 0);
const PRE = T0 - 50 * 60 * 1000;

const dayPeriod: Period = {
  start: '2026-12-23', end: '2026-12-23', startTs: T0, endTs: T1, tz: 'UTC', now: NOW, preset: 'today',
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
  return {
    prepare: (sql: string) => prepare(sql),
    async batch(stmts: { run: () => Promise<unknown> }[]) {
      db.exec('BEGIN');
      try {
        const out = [];
        for (const s of stmts) out.push(await s.run());
        db.exec('COMMIT');
        return out;
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },
  } as unknown as D1Database;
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
      duration_ms INTEGER, PRIMARY KEY (site_id, session_id)
    );
    CREATE INDEX idx_sess_site ON sessions(site_id, started_at);
    CREATE INDEX idx_sess_site_last_active ON sessions(site_id, last_active_at);
    CREATE TABLE events_202612 (
      id INTEGER PRIMARY KEY AUTOINCREMENT, site_id TEXT NOT NULL,
      visitor_id TEXT NOT NULL, session_id TEXT NOT NULL, ts INTEGER NOT NULL,
      event TEXT NOT NULL, path TEXT NOT NULL, hostname TEXT,
      duration_ms INTEGER, scroll_depth INTEGER, verdict TEXT DEFAULT 'clean',
      browser TEXT, os TEXT, region TEXT, city TEXT,
      utm_source TEXT, utm_term TEXT, utm_content TEXT,
      ft_source TEXT, ft_medium TEXT, ft_campaign TEXT,
      revenue_usd REAL, revenue REAL, currency TEXT,
      bot_flags INTEGER NOT NULL DEFAULT 0, ref_domain TEXT
    );
    CREATE INDEX idx_ev202612_session ON events_202612(session_id);
    CREATE INDEX idx_ev202612_site_ts ON events_202612(site_id, ts);
    CREATE TABLE rollup_site_daily (
      site_id TEXT, day TEXT, pv INTEGER DEFAULT 0, uv INTEGER DEFAULT 0,
      sessions INTEGER DEFAULT 0,
      bot_count INTEGER DEFAULT 0, suspect_count INTEGER DEFAULT 0,
      crawler_count INTEGER DEFAULT 0, clean_count INTEGER DEFAULT 0,
      conversions INTEGER DEFAULT 0, revenue_usd REAL DEFAULT 0,
      dc_pv INTEGER DEFAULT 0, zero_pv INTEGER DEFAULT 0,
      fake_pv INTEGER DEFAULT 0, search_ref_pv INTEGER DEFAULT 0,
      PRIMARY KEY (site_id, day)
    );
    CREATE TABLE rollup_page_daily (
      site_id TEXT, day TEXT, hostname TEXT, path TEXT,
      pv INTEGER DEFAULT 0, uv INTEGER DEFAULT 0, sessions INTEGER DEFAULT 0,
      bounces INTEGER DEFAULT 0, total_duration_ms INTEGER DEFAULT 0,
      pv_clean INTEGER DEFAULT 0, uv_clean INTEGER DEFAULT 0,
      PRIMARY KEY (site_id, day, hostname, path)
    );
    CREATE TABLE rollup_source_daily (
      site_id TEXT, day TEXT, source TEXT, medium TEXT, campaign TEXT,
      pv INTEGER DEFAULT 0, uv INTEGER DEFAULT 0, sessions INTEGER DEFAULT 0,
      conversions INTEGER DEFAULT 0, revenue_usd REAL DEFAULT 0,
      pv_clean INTEGER DEFAULT 0, uv_clean INTEGER DEFAULT 0,
      PRIMARY KEY (site_id, day, source, medium, campaign)
    );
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
  return rows.map((r, i) => ({
    slot: r.slot ?? i,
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
let deployed: LegacyReport;
let deployedQueries: { quality: typeof quality; alerts: typeof alerts };
const legacyDirs: string[] = [];

async function loadReport(sha: string, withOpt: boolean): Promise<LegacyReport> {
  const dir = mkdtempSync(join(tmpdir(), `pvuv-${sha.slice(0, 7)}-`));
  legacyDirs.push(dir);
  if (withOpt) {
    writeFileSync(
      join(dir, 'dashboard-opt.ts'),
      execFileSync('git', ['show', `${sha}:workers/api/src/dashboard-opt.ts`], { encoding: 'utf8' }),
    );
  }
  const src = execFileSync('git', ['show', `${sha}:workers/api/src/plausible-report.ts`], { encoding: 'utf8' });
  const rewritten = src
    .replace("from './queries'", "from '/workspace/workers/api/src/queries.ts'")
    .replace("from '../../../shared/ids'", "from '/workspace/shared/ids.ts'")
    .replace("from '../../../shared/events'", "from '/workspace/shared/events.ts'")
    .replace("from '../../../shared/tz'", "from '/workspace/shared/tz.ts'");
  writeFileSync(join(dir, 'plausible-report.ts'), rewritten);
  return await import(pathToFileURL(join(dir, 'plausible-report.ts')).href) as LegacyReport;
}

async function loadQueries(sha: string): Promise<{ quality: typeof quality; alerts: typeof alerts }> {
  const dir = mkdtempSync(join(tmpdir(), `pvuv-q-${sha.slice(0, 7)}-`));
  legacyDirs.push(dir);
  const src = execFileSync('git', ['show', `${sha}:workers/api/src/queries.ts`], { encoding: 'utf8' });
  const rewritten = src
    .replace("from './plausible-report'", "from '/workspace/workers/api/src/plausible-report.ts'")
    .replace("from '../../../shared/flags'", "from '/workspace/shared/flags.ts'")
    .replace("from '../../../shared/tz'", "from '/workspace/shared/tz.ts'")
    .replace("from '../../../shared/events'", "from '/workspace/shared/events.ts'")
    .replace("from '../../../shared/config.gen'", "from '/workspace/shared/config.gen.ts'");
  writeFileSync(join(dir, 'queries.ts'), rewritten);
  return await import(pathToFileURL(join(dir, 'queries.ts')).href) as { quality: typeof quality; alerts: typeof alerts };
}

before(async () => {
  legacy = await loadReport('5e099df', false);
  deployed = await loadReport('4689980c6c7e1ea652c1c9f335283ae3cca5492e', true);
  deployedQueries = await loadQueries('4689980c6c7e1ea652c1c9f335283ae3cca5492e');
});

after(() => {
  for (const dir of legacyDirs) rmSync(dir, { recursive: true, force: true });
});

function liveCases(d1: D1Database) {
  const total = reportBuckets(dayPeriod, 'total');
  const hours = reportBuckets(dayPeriod, 'hour');
  return [
    { name: 'unfiltered overview', run: (mod: LegacyReport) => mod.reportMetrics(d1, SITE, dayPeriod, total, []) },
    { name: 'hourly overview', run: (mod: LegacyReport) => mod.reportMetrics(d1, SITE, dayPeriod, hours, []) },
    { name: 'overview entry_page=/pre', run: (mod: LegacyReport) => mod.reportMetrics(d1, SITE, dayPeriod, total, [filter('entry_page', '/pre')]) },
    { name: 'overview exit_page=/c', run: (mod: LegacyReport) => mod.reportMetrics(d1, SITE, dayPeriod, total, [filter('exit_page', '/c')]) },
    { name: 'source breakdown entry_page=/landing', run: (mod: LegacyReport) => mod.reportBreakdown(d1, SITE, 'source', dayPeriod, 10, [filter('entry_page', '/landing')]) },
    { name: 'unfiltered source', run: (mod: LegacyReport) => mod.reportBreakdown(d1, SITE, 'source', dayPeriod, 10, []) },
    { name: 'unfiltered country', run: (mod: LegacyReport) => mod.reportBreakdown(d1, SITE, 'country', dayPeriod, 10, []) },
    { name: 'unfiltered page', run: (mod: LegacyReport) => mod.reportBreakdown(d1, SITE, 'page', dayPeriod, 10, []) },
    { name: 'unfiltered browser', run: (mod: LegacyReport) => mod.reportBreakdown(d1, SITE, 'browser', dayPeriod, 10, []) },
    { name: 'entry_page breakdown', run: (mod: LegacyReport) => mod.reportBreakdown(d1, SITE, 'entry_page', dayPeriod, 10, []) },
    { name: 'exit_page breakdown', run: (mod: LegacyReport) => mod.reportBreakdown(d1, SITE, 'exit_page', dayPeriod, 10, []) },
  ];
}

function assertSameReport(name: string, got: unknown, want: unknown) {
  if (Array.isArray(got) && got[0] && 'slot' in (got[0] as object)) {
    assert.deepEqual(overview(got as Parameters<typeof overview>[0]), overview(want as Parameters<typeof overview>[0]), name);
  } else {
    assert.deepEqual(breakdown(got as Parameters<typeof breakdown>[0]), breakdown(want as Parameters<typeof breakdown>[0]), name);
  }
}

describe('generated report SQL on node:sqlite', () => {
  it('scans period and session-history via site_ts instead of the session_id index', async () => {
    const d1 = sqliteD1(seed());
    const periodScan = await reportInput(d1, SITE, dayPeriod, [], false);
    assert.ok(periodScan);
    assert.match(periodScan.sql, /INDEXED BY idx_ev202612_site_ts/);
    assert.doesNotMatch(periodScan.sql, /idx_ev202612_session/);
    assert.match(periodScan.sql, /t\.site_id=\? AND t\.ts>=\? AND t\.ts<\?/);
    assert.match(periodScan.sql, /t\.session_id IN \(SELECT session_id FROM candidates\)/);

    const visitScan = await reportInput(d1, SITE, dayPeriod, [], true);
    assert.ok(visitScan);
    assert.match(visitScan.sql, /INDEXED BY idx_ev202612_site_ts/);
    assert.match(visitScan.sql, /t\.session_id IN \(SELECT session_id FROM candidates\)/);
    assert.doesNotMatch(visitScan.sql, /INNER JOIN candidates/);
    assert.doesNotMatch(visitScan.sql, /idx_ev202612_session/);
  });

  it('keeps a linear site_ts plan without stats (no candidates-outer nested loop)', async () => {
    const sqlite = seed();
    const d1 = sqliteD1(sqlite);
    const visitScan = await reportInput(d1, SITE, dayPeriod, [], true);
    assert.ok(visitScan);
    const plan = await d1.prepare(`EXPLAIN QUERY PLAN WITH ${visitScan.sql} SELECT 1 FROM raw LIMIT 1`)
      .bind(...visitScan.args).all<{ detail: string }>();
    const details = plan.results.map((r) => r.detail).join('\n');
    assert.match(details, /idx_ev202612_site_ts/);
    assert.doesNotMatch(details, /SCAN c[\s\S]*SEARCH t USING INDEX idx_ev202612_site_ts/);
    assert.doesNotMatch(details, /idx_ev202612_session/);
  });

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

  it('matches 5e099df and 4689980 for the same live inputs', async () => {
    const d1 = sqliteD1(seed());
    const current: LegacyReport = { reportMetrics, reportBreakdown };
    for (const c of liveCases(d1)) {
      const got = await c.run(current);
      assertSameReport(`${c.name} vs 5e099df`, got, await c.run(legacy));
      assertSameReport(`${c.name} vs 4689980`, got, await c.run(deployed));
    }

    const hourly = overview(await reportMetrics(d1, SITE, dayPeriod, reportBuckets(dayPeriod, 'hour'), []));
    assert.equal(hourly[0].visits, 2);

    const p24 = parsePeriod('24h', 'UTC', NOW);
    assert.equal(p24.subDay, true);
    assert.equal(p24.start, '2026-12-22');
    assert.equal(p24.end, '2026-12-23');
    const current24: LegacyReport = { reportMetrics, reportBreakdown };
    const cases24 = [
      { name: '24h overview', run: (mod: LegacyReport) => mod.reportMetrics(d1, SITE, p24, reportBuckets(p24, 'total'), []) },
      { name: '24h page', run: (mod: LegacyReport) => mod.reportBreakdown(d1, SITE, 'page', p24, 10, []) },
      { name: '24h source', run: (mod: LegacyReport) => mod.reportBreakdown(d1, SITE, 'source', p24, 10, []) },
    ];
    for (const c of cases24) {
      assertSameReport(`${c.name} vs 4689980`, await c.run(current24), await c.run(deployed));
    }
  });

  it('does not serve rollup page/source numbers that differ from live 4689980', async () => {
    const sqlite = seed();
    sqlite.prepare(`
      INSERT INTO rollup_site_daily (site_id, day, pv, uv, sessions) VALUES (?, ?, 1, 1, 1)
    `).run(SITE, '2026-12-23');
    sqlite.prepare(`
      INSERT INTO rollup_page_daily
        (site_id, day, hostname, path, pv, uv, sessions, bounces, total_duration_ms, pv_clean, uv_clean)
      VALUES (?, ?, 'ex.com', '/rolled', 10, 9, 8, 1, 5000, 7, 6)
    `).run(SITE, '2026-12-23');
    sqlite.prepare(`
      INSERT INTO rollup_source_daily
        (site_id, day, source, medium, campaign, pv, uv, sessions, conversions, revenue_usd, pv_clean, uv_clean)
      VALUES (?, ?, 'newsletter', '', '', 4, 3, 2, 0, 0, 4, 3)
    `).run(SITE, '2026-12-23');
    const d1 = sqliteD1(sqlite);
    const pages = await reportBreakdown(d1, SITE, 'page', dayPeriod, 10, []);
    assert.equal(pages.some((r) => r.key === '/rolled'), false);
    assertSameReport('page ignores rollup', pages, await deployed.reportBreakdown(d1, SITE, 'page', dayPeriod, 10, []));
    const sources = await reportBreakdown(d1, SITE, 'source', dayPeriod, 10, []);
    assert.equal(sources.some((r) => r.key === 'newsletter'), false);
    assertSameReport('source ignores rollup', sources, await deployed.reportBreakdown(d1, SITE, 'source', dayPeriod, 10, []));
  });

  it('does not JOIN candidates onto eligible for event-level live breakdowns', () => {
    const src = readFileSync(new URL('./plausible-report.ts', import.meta.url), 'utf8');
    assert.doesNotMatch(src, /FROM eligible e JOIN candidates c USING\(session_id\)/);
    assert.match(src, /JOIN sessions s ON s\.site_id=\? AND s\.session_id=e\.session_id/);
  });

  it('serves unfiltered cards from dash_* after refresh and still matches 4689980', async () => {
    const sqlite = seed();
    sqlite.exec(`
      INSERT INTO sessions (
        session_id, site_id, visitor_id, entry_page, exit_page, pageviews, is_bounce,
        source, channel, started_at, last_active_at, last_pageview_at, verdict
      ) VALUES ('s-scroll', '${SITE}', 'v-scroll', '/x', '/x', 1, 0, 'direct', 'direct',
        ${T0 + 4 * 3600_000}, ${T0 + 4 * 3600_000 + 2000}, ${T0 + 4 * 3600_000}, 'clean');
      INSERT INTO events_202612 (
        site_id, visitor_id, session_id, ts, event, path, hostname, duration_ms, scroll_depth, verdict
      ) VALUES
        ('${SITE}', 'v-scroll', 's-scroll', ${T0 + 4 * 3600_000}, 'pageview', '/x', 'ex.com', NULL, NULL, 'clean'),
        ('${SITE}', 'v-scroll', 's-scroll', ${T0 + 4 * 3600_000 + 1000}, 'page_pulse', '/x', 'ex.com', NULL, 80, 'clean');
    `);
    sqlite.exec(readFileSync('/workspace/migrations/0024_dash_hour_summaries.sql', 'utf8'));
    const d1 = sqliteD1(sqlite);
    const live = await Promise.all(liveCases(d1).map(async (c) => ({ name: c.name, rows: await c.run(deployed) })));
    await refreshUntilCovered(d1);
    const current: LegacyReport = { reportMetrics, reportBreakdown };
    for (const c of liveCases(d1)) {
      assertSameReport(`${c.name} after summary vs 4689980`, await c.run(current), live.find((r) => r.name === c.name)!.rows);
    }
    const total = reportBuckets(dayPeriod, 'total');
    assert.deepEqual(kpis(await reportMetrics(d1, SITE, dayPeriod, total, [])), kpis(await deployed.reportMetrics(d1, SITE, dayPeriod, total, [])));
    const p24 = parsePeriod('24h', 'UTC', NOW);
    const cases24 = [
      { name: '24h overview', run: (mod: LegacyReport) => mod.reportMetrics(d1, SITE, p24, reportBuckets(p24, 'total'), []) },
      { name: '24h page', run: (mod: LegacyReport) => mod.reportBreakdown(d1, SITE, 'page', p24, 10, []) },
      { name: '24h source', run: (mod: LegacyReport) => mod.reportBreakdown(d1, SITE, 'source', p24, 10, []) },
    ];
    for (const c of cases24) {
      assertSameReport(`${c.name} after summary vs 4689980`, await c.run(current), await c.run(deployed));
    }
    assert.deepEqual(
      kpis(await reportMetrics(d1, SITE, p24, reportBuckets(p24, 'total'), [])),
      kpis(await deployed.reportMetrics(d1, SITE, p24, reportBuckets(p24, 'total'), [])),
    );
    const at1630 = Date.UTC(2026, 11, 23, 16, 30, 0);
    await refreshUntilCovered(d1, at1630);
    const p24mid = parsePeriod('24h', 'UTC', at1630);
    assert.deepEqual(
      kpis(await reportMetrics(d1, SITE, p24mid, reportBuckets(p24mid, 'total'), [])),
      kpis(await deployed.reportMetrics(d1, SITE, p24mid, reportBuckets(p24mid, 'total'), [])),
    );
    assert.equal(localHourStart(dayPeriod.startTs, 'UTC'), dayPeriod.startTs);
    const pages = await reportBreakdown(d1, SITE, 'page', dayPeriod, 10, []);
    const scroll = pages.find((r) => r.key === '/x');
    assert.ok(scroll);
    assert.equal(scroll!.time_on_page ?? null, null);
    const exits = await reportBreakdown(d1, SITE, 'exit_page', dayPeriod, 10, []);
    assert.ok(exits.some((r) => typeof r.exit_rate === 'number'));
  });

  it('looks up one dimension via the dash_dim_uv primary key without sqlite_stat1', async () => {
    const sqlite = seed();
    sqlite.exec(readFileSync('/workspace/migrations/0024_dash_hour_summaries.sql', 'utf8'));
    const d1 = sqliteD1(sqlite);
    await refreshUntilCovered(d1);
    const plan = await d1.prepare(`EXPLAIN QUERY PLAN ${DASH_DIM_UV_LOOKUP_SQL}`)
      .bind(SITE, 'page', T0, NOW).all<{ detail: string }>();
    const details = plan.results.map((r) => r.detail).join('\n');
    assert.match(details, /site_id=\? AND dim=\? AND hour_ts/);
    assert.doesNotMatch(details, /site_id=\? AND hour_ts>\? AND hour_ts<\?\)/);
    const hourPlan = await d1.prepare(`
      EXPLAIN QUERY PLAN
      SELECT key, SUM(pageviews) FROM dash_dim_hour
      WHERE site_id=? AND dim=? AND hour_ts>=? AND hour_ts<? GROUP BY key
    `).bind(SITE, 'source', T0, NOW).all<{ detail: string }>();
    const hourDetails = hourPlan.results.map((r) => r.detail).join('\n');
    assert.match(hourDetails, /site_id=\? AND dim=\? AND hour_ts/);
  });

  it('keeps serving summaries at :00 before the :05 cron', async () => {
    const sqlite = seed();
    sqlite.exec(readFileSync('/workspace/migrations/0024_dash_hour_summaries.sql', 'utf8'));
    const d1 = sqliteD1(sqlite);
    const at1505 = Date.UTC(2026, 11, 23, 15, 5, 0);
    await refreshUntilCovered(d1, at1505);
    const at1600 = Date.UTC(2026, 11, 23, 16, 0, 0);
    const period: Period = { ...dayPeriod, now: at1600, endTs: T1 };
    assert.equal(await summaryCoverageOk(d1, SITE, period), true);
    const summary = await metricsFromSummary(d1, SITE, period, reportBuckets(period, 'total'));
    assert.ok(summary);
    assert.equal(summary[0]!.pageviews > 0, true);
  });

  it('fills the current local day first so today can leave live scans after one cron', async () => {
    const sqlite = seed();
    sqlite.exec(readFileSync('/workspace/migrations/0024_dash_hour_summaries.sql', 'utf8'));
    const d1 = sqliteD1(sqlite);
    const first = await refreshSiteDashSummary(d1, SITE, 'UTC', NOW);
    assert.ok(first);
    assert.ok(first.hours.length >= 16 && first.hours.length <= 24);
    assert.equal(first.more, true);
    const n = sqlite.prepare('SELECT COUNT(*) AS n FROM dash_site_hour WHERE site_id=?').get(SITE) as { n: number };
    assert.ok(n.n >= 16 && n.n <= 24);
    assert.equal(await summaryCoverageOk(d1, SITE, dayPeriod), true);
  });

  it('rewrites the closed previous hour after a missed :05 cron', async () => {
    const sqlite = seed();
    sqlite.exec(readFileSync('/workspace/migrations/0024_dash_hour_summaries.sql', 'utf8'));
    const d1 = sqliteD1(sqlite);
    const at1405 = Date.UTC(2026, 11, 23, 14, 5, 0);
    await refreshUntilCovered(d1, at1405);
    const hour15start = Date.UTC(2026, 11, 23, 15, 0, 0);
    assert.equal(
      sqlite.prepare('SELECT 1 AS ok FROM dash_site_hour WHERE site_id=? AND hour_ts=?').get(SITE, hour15start),
      undefined,
    );
    const at1605 = Date.UTC(2026, 11, 23, 16, 5, 0);
    const repaired = await refreshSiteDashSummary(d1, SITE, 'UTC', at1605);
    assert.ok(repaired);
    assert.ok(repaired.hours.includes(hour15start));
    const hour15 = sqlite.prepare(
      'SELECT 1 AS ok FROM dash_site_hour WHERE site_id=? AND hour_ts=?',
    ).get(SITE, hour15start) as { ok: number } | undefined;
    assert.equal(hour15?.ok, 1);
  });

  it('rewrites a closed hour that was only filled for the first five minutes', async () => {
    const sqlite = seed();
    sqlite.exec(readFileSync('/workspace/migrations/0024_dash_hour_summaries.sql', 'utf8'));
    const d1 = sqliteD1(sqlite);
    const at1605 = Date.UTC(2026, 11, 23, 16, 5, 0);
    await refreshUntilCovered(d1, at1605);
    const hour16 = Date.UTC(2026, 11, 23, 16, 0, 0);
    const present = new Map(
      (sqlite.prepare('SELECT hour_ts, updated_at FROM dash_site_hour WHERE site_id=?').all(SITE) as { hour_ts: number; updated_at: number }[])
        .map((r) => [r.hour_ts, r.updated_at]),
    );
    assert.ok((present.get(hour16) ?? 0) < Date.UTC(2026, 11, 23, 17, 0, 0));
    const later = pickRebuildHours(Date.UTC(2026, 11, 23, 18, 5, 0), 'UTC', present);
    assert.ok(later.includes(hour16));
  });

  it('does not claim coverage for today in the first minutes after midnight', async () => {
    const sqlite = seed();
    sqlite.exec(readFileSync('/workspace/migrations/0024_dash_hour_summaries.sql', 'utf8'));
    const d1 = sqliteD1(sqlite);
    const midnight = Date.UTC(2026, 11, 23, 0, 3, 0);
    const period = parsePeriod('today', 'UTC', midnight);
    assert.equal(await summaryCoverageOk(d1, SITE, period), false);
  });

  it('serves today from the in-progress hour after the first :05', async () => {
    const sqlite = seed();
    sqlite.exec(readFileSync('/workspace/migrations/0024_dash_hour_summaries.sql', 'utf8'));
    const d1 = sqliteD1(sqlite);
    await refreshSiteDashSummary(d1, SITE, 'UTC', Date.UTC(2026, 11, 23, 0, 5, 0));
    const period = parsePeriod('today', 'UTC', Date.UTC(2026, 11, 23, 0, 6, 0));
    assert.equal(await summaryCoverageOk(d1, SITE, period), true);
  });

  it('deletes dim rows by (site_id, hour_ts) and bounds visit overlap scans', async () => {
    const sqlite = seed();
    sqlite.exec(readFileSync('/workspace/migrations/0024_dash_hour_summaries.sql', 'utf8'));
    const d1 = sqliteD1(sqlite);
    await refreshUntilCovered(d1);
    const dimDel = await d1.prepare(`EXPLAIN QUERY PLAN ${DASH_DIM_UV_DELETE_SQL}`)
      .bind(SITE, T0, NOW).all<{ detail: string }>();
    const dimDetails = dimDel.results.map((r) => r.detail).join('\n');
    assert.match(dimDetails, /idx_dash_dim_uv_site_hour/);
    assert.match(dimDetails, /hour_ts/);
    const hourDel = await d1.prepare(`EXPLAIN QUERY PLAN ${DASH_DIM_HOUR_DELETE_SQL}`)
      .bind(SITE, T0, NOW).all<{ detail: string }>();
    assert.match(hourDel.results.map((r) => r.detail).join('\n'), /idx_dash_dim_hour_site_hour/);
    const vis = await d1.prepare(`EXPLAIN QUERY PLAN ${DASH_VISIT_SPAN_SQL}`)
      .bind(SITE, T0, NOW + 86_400_000, NOW + 1).all<{ detail: string }>();
    const visDetails = vis.results.map((r) => r.detail).join('\n');
    assert.match(visDetails, /idx_dash_visit_span/);
    assert.match(visDetails, /last>/);
    assert.match(visDetails, /last</);
    const siteH = await d1.prepare(`EXPLAIN QUERY PLAN ${DASH_SITE_HOUR_RANGE_SQL}`)
      .bind(SITE, T0, NOW).all<{ detail: string }>();
    const siteDetails = siteH.results.map((r) => r.detail).join('\n');
    assert.match(siteDetails, /dash_site_hour/);
    assert.match(siteDetails, /hour_ts/);
    assert.equal(bucketLeadingPartials(T0, NOW, 'UTC').length, 0);
    assert.ok(bucketLeadingPartials(T0 + 30 * 60_000, NOW, 'UTC').length >= 1);
    assert.equal(bucketIsSingleHour(T0, T0 + HOUR_MS, 'UTC'), true);
    assert.equal(bucketIsSingleHour(T0, NOW, 'UTC'), false);
    const src = readFileSync(new URL('./dash-summary.ts', import.meta.url), 'utf8');
    assert.doesNotMatch(src, /json_each\(\$\{unpivot\}\)/);
    assert.doesNotMatch(src, /ALL_DIMS\.map\(dimHourSelect\)\.join/);
    assert.match(src, /for \(const spec of \[\.\.\.EVENT_DIMS/);
    const sess = await d1.prepare(`EXPLAIN QUERY PLAN ${DASH_SESS_MIN_SQL}`)
      .bind(SITE, T0, NOW + HOUR_MS, NOW).all<{ detail: string }>();
    assert.match(sess.results.map((r) => r.detail).join('\n'), /idx_sess_site_last_active/);
    assert.match(DASH_SESS_MIN_SQL, /last_active_at<\?/);
    const uvDayPlan = await d1.prepare(`EXPLAIN QUERY PLAN ${DASH_UV_DAY_FROM_HOUR_SQL}`)
      .bind(T0, SITE, T0).all<{ detail: string }>();
    const uvDayDetails = uvDayPlan.results.map((r) => r.detail).join('\n');
    assert.match(uvDayDetails, /dash_uv_hour/);
    assert.match(uvDayDetails, /hour_ts/);
    assert.doesNotMatch(uvDayDetails, /json_each/);
    assert.match(src, /FROM dash_uv_hour WHERE site_id=\? AND hour_ts=\?/);
    assert.match(src, /COUNT\(dwell\) AS dwell_n/);
    assert.match(src, /kind\+'\*'/);
    const periodPlan = await d1.prepare(
      'EXPLAIN QUERY PLAN SELECT * FROM dash_period WHERE site_id=? AND kind=?',
    ).bind(SITE, 'today').all<{ detail: string }>();
    assert.match(periodPlan.results.map((r) => r.detail).join('\n'), /dash_period/);
    const dayPlan = await d1.prepare(
      'EXPLAIN QUERY PLAN SELECT * FROM dash_site_day WHERE site_id=? AND day_ts=?',
    ).bind(SITE, T0).all<{ detail: string }>();
    assert.match(dayPlan.results.map((r) => r.detail).join('\n'), /dash_site_day/);
    const dimPlan = await d1.prepare(
      'EXPLAIN QUERY PLAN SELECT key, uv FROM dash_period_dim WHERE site_id=? AND kind=? AND dim=? LIMIT 10',
    ).bind(SITE, 'today', 'page').all<{ detail: string }>();
    assert.match(dimPlan.results.map((r) => r.detail).join('\n'), /site_id=\? AND kind=\? AND dim=\?/);
    assert.match(src, /LEFT JOIN dash_site_hour h ON h.site_id=\? AND h.hour_ts=b.a/);
    assert.match(src, /LEFT JOIN dash_site_day d ON d.site_id=\? AND d.day_ts=b.a/);
    assert.match(src, /INSERT OR IGNORE INTO dash_dim_uv \(site_id, dim, hour_ts, key, visitor_id\)/);
    assert.match(src, /event NOT IN \$\{ENGAGEMENT\}/);
    assert.doesNotMatch(src, /json_each\(\?\)[^\n]*unpivot/);
    assert.match(src, /WITH vis AS MATERIALIZED/);
    assert.match(src, /LEFT JOIN vis USING\(key\) LEFT JOIN bnc USING\(key\)/);
    assert.match(src, /\(kind === '30d' \|\| kind === '30d\+'\) && gapsInWindow.length > 4/);
    assert.doesNotMatch(src, /\(kind === '7d' \|\| kind === '30d' \|\| kind === '24h'\) && rebuiltHours.length > 4/);
    assert.doesNotMatch(src, /kind LIKE '%\*'/);
    assert.match(src, /CUBE_STAGING\(kind\)/);
    assert.match(src, /idx_dash_dim_uv_day_vis/);
    assert.doesNotMatch(src, /DELETE FROM dash_uv_day WHERE site_id=\? AND day_ts=\?(?! AND)/);
    assert.match(src, /INSERT OR IGNORE INTO dash_uv_day/);
    assert.match(src, /duration_sum\*1\.0/);
    assert.match(src, /CAST\(\$\{keySql\} AS TEXT\)/);
    assert.match(visitKeyExpr("COALESCE(source,'(direct)')"), /CAST\(COALESCE\(source,'\(direct\)'\) AS TEXT\)/);
    const cubePlans: Record<string, string> = {};
    for (const dim of CUBE_VISIT_DIMS) {
      const plan = await d1.prepare(`EXPLAIN QUERY PLAN ${cubeVisitJoinSql(dim.keySql)}`)
        .bind(SITE, T0, NOW + 86_400_000, NOW + 1, SITE, T0, NOW, SITE, dim.dim, T0, NOW)
        .all<{ detail: string }>();
      const details = plan.results.map((r) => r.detail).join('\n');
      cubePlans[dim.dim] = details;
      assert.doesNotMatch(details, /SCAN vis/, dim.dim);
      assert.doesNotMatch(details, /SCAN bnc/, dim.dim);
      assert.match(details, /SEARCH vis USING AUTOMATIC COVERING INDEX \(key=\?\)/, dim.dim);
      assert.match(details, /SEARCH bnc USING AUTOMATIC COVERING INDEX \(key=\?\)/, dim.dim);
    }
    const pruneKind = await d1.prepare(
      'EXPLAIN QUERY PLAN DELETE FROM dash_period_dim WHERE site_id=? AND kind=?',
    ).bind(SITE, CUBE_STAGING('today')).all<{ detail: string }>();
    assert.match(pruneKind.results.map((r) => r.detail).join('\n'), /dash_period_dim/);
    const alertPeriodPlan = await d1.prepare(`EXPLAIN QUERY PLAN ${ALERT_PERIOD_SQL}`)
      .bind(SITE, 'today').all<{ detail: string }>();
    const alertPeriodDetails = alertPeriodPlan.results.map((r) => r.detail).join('\n');
    assert.match(alertPeriodDetails, /dash_period/);
    assert.doesNotMatch(alertPeriodDetails, /sessions/);
    assert.doesNotMatch(alertPeriodDetails, /dash_uv_all/);
    const alertDayPlan = await d1.prepare(`EXPLAIN QUERY PLAN ${ALERT_DAY_SQL}`)
      .bind(SITE, T0, T1).all<{ detail: string }>();
    const alertDayDetails = alertDayPlan.results.map((r) => r.detail).join('\n');
    assert.match(alertDayDetails, /dash_site_day/);
    assert.doesNotMatch(alertDayDetails, /sessions/);
    assert.doesNotMatch(alertDayDetails, /dash_uv_all/);
    const alertHourPlan = await d1.prepare(`EXPLAIN QUERY PLAN ${ALERT_HOUR_SQL}`)
      .bind(SITE, T0, NOW).all<{ detail: string }>();
    assert.match(alertHourPlan.results.map((r) => r.detail).join('\n'), /dash_site_hour/);
    assert.doesNotMatch(alertHourPlan.results.map((r) => r.detail).join('\n'), /sessions/);
    const alertSrcDay = await d1.prepare(`EXPLAIN QUERY PLAN ${ALERT_SOURCE_DAY_SQL}`)
      .bind(SITE, T0, T1).all<{ detail: string }>();
    const alertSrcDayDetails = alertSrcDay.results.map((r) => r.detail).join('\n');
    assert.match(alertSrcDayDetails, /dash_alert_source_day/);
    assert.doesNotMatch(alertSrcDayDetails, /sessions/);
    const alertSrcHour = await d1.prepare(`EXPLAIN QUERY PLAN ${ALERT_SOURCE_HOUR_SQL}`)
      .bind(SITE, T0, NOW).all<{ detail: string }>();
    assert.match(alertSrcHour.results.map((r) => r.detail).join('\n'), /dash_alert_source_hour/);
    assert.doesNotMatch(alertSrcHour.results.map((r) => r.detail).join('\n'), /sessions/);
    const cronSess = await d1.prepare(`EXPLAIN QUERY PLAN ${ALERT_SESS_HOUR_SQL}`)
      .bind(SITE, T0, T0 + HOUR_MS).all<{ detail: string }>();
    assert.match(cronSess.results.map((r) => r.detail).join('\n'), /idx_sess_site/);
    const cronSrc = await d1.prepare(`EXPLAIN QUERY PLAN ${ALERT_SOURCE_HOUR_INSERT_SQL}`)
      .bind(SITE, T0, SITE, T0, T0 + HOUR_MS).all<{ detail: string }>();
    assert.match(cronSrc.results.map((r) => r.detail).join('\n'), /idx_sess_site/);
    const hourSess = await d1.prepare(`EXPLAIN QUERY PLAN ${ALERT_HOUR_SESS_SQL}`)
      .bind(SITE, T0, NOW).all<{ detail: string }>();
    assert.match(hourSess.results.map((r) => r.detail).join('\n'), /dash_site_hour/);
    assert.doesNotMatch(hourSess.results.map((r) => r.detail).join('\n'), /sessions/);
    const alertFn = src.slice(src.indexOf('export async function alertStatsFromSummary'));
    assert.doesNotMatch(alertFn, /FROM sessions/);
    assert.doesNotMatch(alertFn, /dash_uv_all_/);
    assert.match(src, /SUM\(visitors_all\) FROM dash_site_day/);
    assert.match(src, /alertHybridDayRange/);
    assert.match(src, /nextCubeKind/);
    assert.doesNotMatch(src, /if \(cube && \(kind === 'yesterday' \|\| kind === '7d' \|\| kind === '30d'\)\)/);
  });

  it('stores today on dash_period so unfiltered totals do not scan visitor-hour rows', async () => {
    const sqlite = seed();
    sqlite.exec(readFileSync('/workspace/migrations/0024_dash_hour_summaries.sql', 'utf8'));
    const d1 = sqliteD1(sqlite);
    await refreshUntilCovered(d1);
    const cube = sqlite.prepare(
      'SELECT pageviews, visitors FROM dash_period WHERE site_id=? AND kind=?',
    ).get(SITE, 'today') as { pageviews: number; visitors: number };
    assert.ok(cube.pageviews > 0);
    assert.ok(cube.visitors > 0);
    const day = sqlite.prepare(
      'SELECT pageviews FROM dash_site_day WHERE site_id=? AND day_ts=?',
    ).get(SITE, T0) as { pageviews: number };
    assert.equal(day.pageviews, cube.pageviews);
    const pages = await reportBreakdown(d1, SITE, 'page', dayPeriod, 10, []);
    const nonEntry = pages.find((r) => r.key === '/b' || r.key === '/c' || r.key === '/in');
    if (nonEntry) assert.equal(nonEntry.sessions ?? null, null);
    const exits = await reportBreakdown(d1, SITE, 'exit_page', dayPeriod, 10, []);
    assert.ok(exits.some((r) => typeof r.exit_rate === 'number'));
    const leftover = sqlite.prepare(
      "SELECT COUNT(*) AS n FROM dash_period_dim WHERE site_id=? AND kind LIKE '%*'",
    ).get(SITE) as { n: number };
    assert.equal(leftover.n, 0);
    const seven = parsePeriod('7d', 'UTC', NOW);
    const sevenTotal = await reportMetrics(d1, SITE, seven, reportBuckets(seven, 'total'), []);
    const daySum = sqlite.prepare(
      'SELECT COALESCE(SUM(visits),0) AS visits FROM dash_site_day WHERE site_id=? AND day_ts>=? AND day_ts<?',
    ).get(SITE, seven.startTs, seven.endTs) as { visits: number };
    // Cross-midnight visits are counted once for the period, not once per day.
    assert.ok((sevenTotal[0]?.visits ?? 0) <= daySum.visits);
  });

  it('does not serve yesterday breakdowns as today across midnight', async () => {
    const sqlite = seed();
    sqlite.exec(readFileSync('/workspace/migrations/0024_dash_hour_summaries.sql', 'utf8'));
    sqlite.exec(`
      INSERT INTO dash_site_hour (site_id, hour_ts, pageviews, events, conversions, revenue_events,
        clean, suspect, bot, crawler, visits, single_page, bounce_n, bounce_sum, duration_n, visitors,
        converted_visitors, engage_n, updated_at)
      VALUES ('${SITE}', ${T1}, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, ${T1 + 5 * 60_000});
      INSERT INTO dash_period (site_id, kind, start_ts, end_ts, pageviews, events, conversions,
        revenue_events, clean, suspect, bot, crawler, visits, single_page, bounce_n, bounce_sum,
        duration_n, visitors, converted_visitors, engage_n, updated_at)
      VALUES ('${SITE}', 'today', ${T0}, ${T1}, 1, 1, 0, 0, 1, 0, 0, 0, 1, 0, 1, 0, 1, 1, 0, 0, ${T1});
      INSERT INTO dash_period_dim (site_id, kind, dim, key, uv, pageviews, events, pv_clean, sales)
      VALUES ('${SITE}', 'today', 'page', '/yesterday-only', 1, 1, 1, 1, 0);
    `);
    const d1 = sqliteD1(sqlite);
    const period = parsePeriod('today', 'UTC', T1 + 6 * 60_000);
    assert.equal(await summaryCoverageOk(d1, SITE, period), true);
    const pages = await reportBreakdown(d1, SITE, 'page', period, 10, []);
    assert.equal(pages.some((r) => r.key === '/yesterday-only'), false);
  });

  it('serves quality and alerts from dash_* without scanning events', async () => {
    const sqlite = seed();
    sqlite.exec(readFileSync('/workspace/migrations/0024_dash_hour_summaries.sql', 'utf8'));
    const d1 = sqliteD1(sqlite);
    const liveQ = await quality(d1, SITE, dayPeriod);
    const liveA = await alerts(d1, SITE, dayPeriod);
    await refreshUntilCovered(d1);
    const sumQ = await quality(d1, SITE, dayPeriod);
    const sumA = await alerts(d1, SITE, dayPeriod);
    assert.equal(sumQ.totals.clean, liveQ.totals.clean);
    assert.equal(sumQ.totals.suspect, liveQ.totals.suspect);
    assert.equal(sumQ.totals.bot, liveQ.totals.bot);
    assert.equal(sumQ.totals.crawler, liveQ.totals.crawler);
    for (const flag of Object.keys(liveQ.flags)) {
      assert.equal(sumQ.flags[flag] ?? 0, liveQ.flags[flag] ?? 0, flag);
    }
    assert.equal((sumQ.daily[0] as { clean_count: number } | undefined)?.clean_count, liveQ.totals.clean);
    assert.equal(
      (sumQ.daily[0] as { pv: number }).pv,
      sumQ.totals.clean + sumQ.totals.suspect + sumQ.totals.bot + sumQ.totals.crawler,
    );
    assert.equal(sumA.pv, liveA.pv);
    assert.equal(sumA.stats.invalid, liveA.stats.invalid);
    assert.equal(sumA.muted, liveA.muted);
    const src = readFileSync(new URL('./dash-summary.ts', import.meta.url), 'utf8');
    assert.match(src, /FROM dash_flag_hour/);
    assert.match(src, /FROM dash_site_day/);
    assert.match(src, /ALERT_PERIOD_SQL/);
    const cube = sqlite.prepare(
      'SELECT visitors_all, sessions_all, single_page_all FROM dash_period WHERE site_id=? AND kind=?',
    ).get(SITE, 'today') as { visitors_all: number; sessions_all: number; single_page_all: number };
    assert.ok(cube.sessions_all > 0);
  });

  it('keeps the 24h cube at :00 before the :05 cron', async () => {
    const sqlite = seed();
    sqlite.exec(readFileSync('/workspace/migrations/0024_dash_hour_summaries.sql', 'utf8'));
    const d1 = sqliteD1(sqlite);
    const at1605 = Date.UTC(2026, 11, 23, 16, 5, 0);
    await refreshUntilCovered(d1, at1605);
    const at1700 = Date.UTC(2026, 11, 23, 17, 0, 0);
    const p24 = parsePeriod('24h', 'UTC', at1700);
    assert.equal(await summaryCoverageOk(d1, SITE, p24), true);
    const sources = await reportBreakdown(d1, SITE, 'source', p24, 10, []);
    assert.ok(sources.length >= 1);
    const cube = sqlite.prepare(
      'SELECT start_ts FROM dash_period WHERE site_id=? AND kind=?',
    ).get(SITE, '24h') as { start_ts: number };
    assert.equal(cube.start_ts, Date.UTC(2026, 11, 22, 16, 0, 0));
  });

  it('matches 4689980 alerts on 95% bot/crawler traffic', async () => {
    const sqlite = seedBotAlerts('ppv');
    sqlite.exec(readFileSync('/workspace/migrations/0024_dash_hour_summaries.sql', 'utf8'));
    const d1 = sqliteD1(sqlite);
    const want = await deployedQueries.alerts(d1, SITE, dayPeriod);
    await refreshUntilCovered(d1);
    const got = await alerts(d1, SITE, dayPeriod);
    assert.deepEqual(got.alerts.map((a) => a.id).sort(), want.alerts.map((a) => a.id).sort());
    assert.equal(got.alerts.some((a) => a.id === 'pages_per_visitor'), false);
    assert.equal(want.alerts.some((a) => a.id === 'pages_per_visitor'), false);
    const qWant = await deployedQueries.quality(d1, SITE, dayPeriod);
    const qGot = await quality(d1, SITE, dayPeriod);
    assert.equal((qGot.daily[0] as { pv: number }).pv, (qWant.daily[0] as { pv: number }).pv);
    assert.equal(
      (qGot.daily[0] as { pv: number }).pv,
      qGot.totals.clean + qGot.totals.suspect + qGot.totals.bot + qGot.totals.crawler,
    );
  });

  it('matches 4689980 source_concentration on bot referral spam', async () => {
    const sqlite = seedBotAlerts('spam');
    sqlite.exec(readFileSync('/workspace/migrations/0024_dash_hour_summaries.sql', 'utf8'));
    const d1 = sqliteD1(sqlite);
    const want = await deployedQueries.alerts(d1, SITE, dayPeriod);
    await refreshUntilCovered(d1);
    const got = await alerts(d1, SITE, dayPeriod);
    assert.ok(want.alerts.some((a) => a.id === 'source_concentration'));
    assert.deepEqual(got.alerts.map((a) => a.id).sort(), want.alerts.map((a) => a.id).sort());
  });

  it('matches 4689980 7d pages_per_visitor using summed daily UVs', async () => {
    const sqlite = seed();
    sqlite.exec(readFileSync('/workspace/migrations/0024_dash_hour_summaries.sql', 'utf8'));
    const sess = sqlite.prepare(`
      INSERT INTO sessions (
        session_id, site_id, visitor_id, entry_page, exit_page, pageviews, is_bounce,
        source, channel, started_at, last_active_at, last_pageview_at, verdict
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'clean')
    `);
    const ev = sqlite.prepare(`
      INSERT INTO events_202612 (
        site_id, visitor_id, session_id, ts, event, path, hostname, duration_ms, verdict
      ) VALUES (?, ?, ?, ?, 'pageview', '/', 'ex.com', NULL, 'clean')
    `);
    let n = 0;
    for (const day of [19, 20, 21, 22]) {
      const count = day === 22 ? 14 : 12;
      for (let i = 0; i < count; i++) {
        const ts = Date.UTC(2026, 11, day, 10, i, 0);
        sess.run(`s-ret-${n}`, SITE, 'v-ret', '/', '/', 1, 1, 'google', 'organic', ts, ts, ts);
        ev.run(SITE, 'v-ret', `s-ret-${n}`, ts);
        n++;
      }
    }
    const d1 = sqliteD1(sqlite);
    for (const day of [19, 20, 21, 22]) {
      await refreshUntilCovered(d1, Date.UTC(2026, 11, day, 12, 5, 0));
    }
    await refreshUntilCovered(d1);
    copyDashDaysToRollup(sqlite);
    const p7 = parsePeriod('7d', 'UTC', NOW);
    const cube = sqlite.prepare(
      'SELECT visitors_all FROM dash_period WHERE site_id=? AND kind=?',
    ).get(SITE, '7d') as { visitors_all: number } | undefined;
    const summed = sqlite.prepare(
      'SELECT COALESCE(SUM(visitors_all),0) AS n FROM dash_site_day WHERE site_id=? AND day_ts>=? AND day_ts<?',
    ).get(SITE, p7.startTs, p7.endTs) as { n: number };
    const distinct = sqlite.prepare(
      'SELECT COUNT(DISTINCT visitor_id) AS n FROM dash_uv_all_day WHERE site_id=? AND day_ts>=? AND day_ts<?',
    ).get(SITE, p7.startTs, p7.endTs) as { n: number };
    if (cube) assert.equal(cube.visitors_all, summed.n);
    assert.ok(summed.n > distinct.n);
    const want = await deployedQueries.alerts(d1, SITE, p7);
    const got = await alerts(d1, SITE, p7);
    assert.equal(got.pv, want.pv);
    assert.deepEqual(got.alerts.map((a) => a.id).sort(), want.alerts.map((a) => a.id).sort());
    assert.equal(got.alerts.some((a) => a.id === 'pages_per_visitor'), false);
    assert.equal(want.alerts.some((a) => a.id === 'pages_per_visitor'), false);
  });

  it('matches 4689980 24h alert PV from yesterday rollup plus today', async () => {
    const sqlite = seed();
    sqlite.exec(readFileSync('/workspace/migrations/0024_dash_hour_summaries.sql', 'utf8'));
    const morning = Date.UTC(2026, 11, 22, 10, 0, 0);
    sqlite.prepare(`
      INSERT INTO sessions (
        session_id, site_id, visitor_id, entry_page, exit_page, pageviews, is_bounce,
        source, channel, started_at, last_active_at, last_pageview_at, verdict
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'clean')
    `).run('s-y-am', SITE, 'v-y-am', '/', '/', 1, 1, 'google', 'organic', morning, morning, morning);
    sqlite.prepare(`
      INSERT INTO events_202612 (
        site_id, visitor_id, session_id, ts, event, path, hostname, duration_ms, verdict
      ) VALUES (?, ?, ?, ?, 'pageview', '/', 'ex.com', NULL, 'clean')
    `).run(SITE, 'v-y-am', 's-y-am', morning);
    const d1 = sqliteD1(sqlite);
    await refreshUntilCovered(d1, Date.UTC(2026, 11, 22, 23, 55, 0));
    await refreshUntilCovered(d1);
    copyDashDaysToRollup(sqlite);
    const p24 = parsePeriod('24h', 'UTC', NOW);
    const days = alertHybridDayRange(p24);
    assert.equal(days.lo, Date.UTC(2026, 11, 22, 0, 0, 0));
    assert.equal(days.hi, T1);
    const want = await deployedQueries.alerts(d1, SITE, p24);
    const got = await alerts(d1, SITE, p24);
    assert.equal(got.pv, want.pv);
    const qWant = await deployedQueries.quality(d1, SITE, p24);
    const qGot = await quality(d1, SITE, p24);
    assert.equal(qGot.totals.clean, qWant.totals.clean);
    assert.equal(qGot.totals.bot, qWant.totals.bot);
    assert.equal(
      qGot.totals.clean + qGot.totals.suspect + qGot.totals.bot + qGot.totals.crawler,
      qWant.totals.clean + qWant.totals.suspect + qWant.totals.bot + qWant.totals.crawler,
    );
    assert.ok(
      qGot.totals.clean + qGot.totals.suspect + qGot.totals.bot + qGot.totals.crawler
        < got.pv,
    );
  });

  it('serves alerts from dash_* just after midnight without a live fallback', async () => {
    const sqlite = seed();
    sqlite.exec(readFileSync('/workspace/migrations/0024_dash_hour_summaries.sql', 'utf8'));
    const d1 = sqliteD1(sqlite);
    await refreshUntilCovered(d1, Date.UTC(2026, 11, 22, 23, 55, 0));
    const midnight = Date.UTC(2026, 11, 23, 0, 3, 0);
    const today = parsePeriod('today', 'UTC', midnight);
    assert.equal(await summaryCoverageOk(d1, SITE, today), false);
    const stats = await alertStatsFromSummary(d1, SITE, today);
    assert.ok(stats);
    await alerts(d1, SITE, today);
    const p24 = parsePeriod('24h', 'UTC', midnight);
    const a24 = await alerts(d1, SITE, p24);
    const q24 = await quality(d1, SITE, p24);
    const qWant = await deployedQueries.quality(d1, SITE, p24);
    assert.ok(await alertStatsFromSummary(d1, SITE, p24));
    assert.equal(q24.totals.clean, qWant.totals.clean);
    assert.equal(q24.totals.bot, qWant.totals.bot);
    assert.equal(typeof a24.pv, 'number');
  });

  it('does not treat one hour row as coverage for yesterday, 7d, or old custom ranges', async () => {
    const sqlite = seed();
    sqlite.exec(readFileSync('/workspace/migrations/0024_dash_hour_summaries.sql', 'utf8'));
    sqlite.exec(`
      INSERT INTO dash_site_hour (site_id, hour_ts, pageviews, events, conversions, revenue_events,
        clean, suspect, bot, crawler, visits, single_page, bounce_n, bounce_sum, duration_n, visitors,
        converted_visitors, engage_n, updated_at)
      VALUES ('${SITE}', ${NOW}, 9, 9, 0, 0, 9, 0, 0, 0, 1, 0, 1, 0, 1, 1, 0, 0, ${NOW});
    `);
    const d1 = sqliteD1(sqlite);
    const y = parsePeriod('yesterday', 'UTC', NOW);
    const p7 = parsePeriod('7d', 'UTC', NOW);
    const p30 = parsePeriod('30d', 'UTC', NOW);
    assert.equal(await alertStatsFromSummary(d1, SITE, y), null);
    assert.equal(await alertStatsFromSummary(d1, SITE, p7), null);
    assert.equal(await alertStatsFromSummary(d1, SITE, p30), null);
    assert.equal(await qualityFromSummary(d1, SITE, y), null);
    const old: Period = {
      start: '2026-11-01', end: '2026-11-02',
      startTs: Date.UTC(2026, 10, 1), endTs: Date.UTC(2026, 10, 3),
      tz: 'UTC', now: NOW,
    };
    assert.equal(await qualityFromSummary(d1, SITE, old), null);
    assert.equal(await alertStatsFromSummary(d1, SITE, old), null);
  });

  it('serves yesterday from the today cube at 00:03 without grain scans', async () => {
    const sqlite = seed();
    sqlite.exec(readFileSync('/workspace/migrations/0024_dash_hour_summaries.sql', 'utf8'));
    const d1 = sqliteD1(sqlite);
    await refreshUntilCovered(d1, Date.UTC(2026, 11, 23, 16, 5, 0));
    const todayCube = sqlite.prepare(
      'SELECT pageviews, start_ts FROM dash_period WHERE site_id=? AND kind=?',
    ).get(SITE, 'today') as { pageviews: number; start_ts: number };
    const yestCube = sqlite.prepare(
      'SELECT pageviews, start_ts FROM dash_period WHERE site_id=? AND kind=?',
    ).get(SITE, 'yesterday') as { pageviews: number; start_ts: number } | undefined;
    const midnight = Date.UTC(2026, 11, 24, 0, 3, 0);
    const y = parsePeriod('yesterday', 'UTC', midnight);
    assert.equal(todayCube.start_ts, y.startTs);
    assert.equal(await summaryCoverageOk(d1, SITE, y), true);
    const rows = await reportMetrics(d1, SITE, y, reportBuckets(y, 'total'), []);
    assert.equal(rows[0]?.pageviews, todayCube.pageviews);
    if (yestCube) assert.notEqual(rows[0]?.pageviews, yestCube.pageviews);
  });

  it('serves midnight 7d/30d from prebuilt next cubes, not the previous calendar window', async () => {
    const sqlite = seed();
    sqlite.exec(readFileSync('/workspace/migrations/0024_dash_hour_summaries.sql', 'utf8'));
    const midnight = Date.UTC(2026, 11, 24, 0, 3, 0);
    const p7 = parsePeriod('7d', 'UTC', midnight);
    const p30 = parsePeriod('30d', 'UTC', midnight);
    sqlite.exec(`
      INSERT OR REPLACE INTO dash_period (site_id, kind, start_ts, end_ts, pageviews, events, conversions,
        revenue_events, clean, suspect, bot, crawler, visits, single_page, bounce_n, bounce_sum,
        duration_n, visitors, converted_visitors, engage_n, updated_at)
      VALUES
        ('${SITE}', '7d', ${Date.UTC(2026, 11, 16)}, ${T0}, 600, 600, 0, 0, 600, 0, 0, 0, 1, 0, 1, 0, 1, 1, 0, 0, ${NOW}),
        ('${SITE}', '7d+', ${p7.startTs}, ${p7.endTs}, 1100, 1100, 0, 0, 1100, 0, 0, 0, 1, 0, 1, 0, 1, 1, 0, 0, ${NOW}),
        ('${SITE}', '30d', ${Date.UTC(2026, 10, 23)}, ${T0}, 600, 600, 0, 0, 600, 0, 0, 0, 1, 0, 1, 0, 1, 1, 0, 0, ${NOW}),
        ('${SITE}', '30d+', ${p30.startTs}, ${p30.endTs}, 1100, 1100, 0, 0, 1100, 0, 0, 0, 1, 0, 1, 0, 1, 1, 0, 0, ${NOW});
      INSERT OR REPLACE INTO dash_period_dim (site_id, kind, dim, key, uv, pageviews, events, pv_clean, sales)
      VALUES
        ('${SITE}', '7d', 'page', '/old', 1, 500, 500, 500, 0),
        ('${SITE}', '7d+', 'page', '/new', 1, 1000, 1000, 1000, 0),
        ('${SITE}', '30d', 'page', '/old', 1, 500, 500, 500, 0),
        ('${SITE}', '30d+', 'page', '/new', 1, 1000, 1000, 1000, 0);
    `);
    const d1 = sqliteD1(sqlite);
    assert.equal(nextCubeKind('7d'), '7d+');
    assert.equal(await summaryCoverageOk(d1, SITE, p7), true);
    const seven = await metricsFromSummary(d1, SITE, p7, reportBuckets(p7, 'total'));
    assert.equal(seven?.[0]?.pageviews, 1100);
    const pages = await reportBreakdown(d1, SITE, 'page', p7, 10, []);
    assert.equal(pages[0]?.key, '/new');
    assert.equal(pages.some((r) => r.key === '/old'), false);
    const a7 = await alertStatsFromSummary(d1, SITE, p7);
    assert.equal(a7?.pv, 1100);
    const thirty = await metricsFromSummary(d1, SITE, p30, reportBuckets(p30, 'total'));
    assert.equal(thirty?.[0]?.pageviews, 1100);
  });

  it('does not serve a stale 7d/yesterday cube after cron has been stopped', async () => {
    const sqlite = seed();
    sqlite.exec(readFileSync('/workspace/migrations/0024_dash_hour_summaries.sql', 'utf8'));
    sqlite.exec(`
      INSERT OR REPLACE INTO dash_period (site_id, kind, start_ts, end_ts, pageviews, events, conversions,
        revenue_events, clean, suspect, bot, crawler, visits, single_page, bounce_n, bounce_sum,
        duration_n, visitors, converted_visitors, engage_n, updated_at)
      VALUES
        ('${SITE}', '7d', ${Date.UTC(2026, 11, 16)}, ${T0}, 600, 600, 0, 0, 600, 0, 0, 0, 1, 0, 1, 0, 1, 1, 0, 0, ${NOW}),
        ('${SITE}', 'yesterday', ${Date.UTC(2026, 11, 22)}, ${T0}, 99, 99, 0, 0, 99, 0, 0, 0, 1, 0, 1, 0, 1, 1, 0, 0, ${NOW});
    `);
    const d1 = sqliteD1(sqlite);
    const later = Date.UTC(2026, 11, 29, 12, 0, 0);
    const p7 = parsePeriod('7d', 'UTC', later);
    const y = parsePeriod('yesterday', 'UTC', later);
    assert.equal(await summaryCoverageOk(d1, SITE, p7), false);
    assert.equal(await metricsFromSummary(d1, SITE, p7, reportBuckets(p7, 'total')), null);
    assert.equal(await alertStatsFromSummary(d1, SITE, p7), null);
    assert.equal(await summaryCoverageOk(d1, SITE, y), false);
    assert.equal(await metricsFromSummary(d1, SITE, y, reportBuckets(y, 'total')), null);
  });

  it('does not treat yesterday as covered at midnight without the today cube', async () => {
    const sqlite = seed();
    sqlite.exec(readFileSync('/workspace/migrations/0024_dash_hour_summaries.sql', 'utf8'));
    sqlite.exec(`
      INSERT OR REPLACE INTO dash_period (site_id, kind, start_ts, end_ts, pageviews, events, conversions,
        revenue_events, clean, suspect, bot, crawler, visits, single_page, bounce_n, bounce_sum,
        duration_n, visitors, converted_visitors, engage_n, updated_at)
      VALUES ('${SITE}', 'yesterday', ${Date.UTC(2026, 11, 22)}, ${T0}, 99, 99, 0, 0, 99, 0, 0, 0, 1, 0, 1, 0, 1, 1, 0, 0, ${NOW});
    `);
    const d1 = sqliteD1(sqlite);
    const midnight = Date.UTC(2026, 11, 24, 0, 3, 0);
    const y = parsePeriod('yesterday', 'UTC', midnight);
    assert.equal(y.startTs, Date.UTC(2026, 11, 23));
    assert.equal(await summaryCoverageOk(d1, SITE, y), false);
    assert.equal(await metricsFromSummary(d1, SITE, y, reportBuckets(y, 'total')), null);
  });

  it('does not cover 24h alerts until hybrid yesterday+today hours are complete', async () => {
    const sqlite = seed();
    sqlite.exec(readFileSync('/workspace/migrations/0024_dash_hour_summaries.sql', 'utf8'));
    const hourIns = sqlite.prepare(`
      INSERT INTO dash_site_hour (site_id, hour_ts, pageviews, events, conversions, revenue_events,
        clean, suspect, bot, crawler, visits, single_page, bounce_n, bounce_sum, duration_n, visitors,
        converted_visitors, engage_n, updated_at)
      VALUES (?, ?, ?, 0, 0, 0, ?, 0, 0, 0, 1, 0, 1, 0, 1, 1, 0, 0, ?)
    `);
    // Rolling 25h from 15:00 yesterday is filled; yesterday 00:00-12:00 is not.
    for (let h = Date.UTC(2026, 11, 22, 15, 0, 0); h <= NOW; h += HOUR_MS) {
      hourIns.run(SITE, h, 20, 20, h + HOUR_MS);
    }
    sqlite.exec(`
      INSERT INTO dash_site_day (site_id, day_ts, pageviews, events, conversions, revenue_events,
        clean, suspect, bot, crawler, visits, single_page, bounce_n, bounce_sum, duration_n, visitors,
        converted_visitors, engage_n, visitors_all, sessions_all, single_page_all, updated_at)
      VALUES ('${SITE}', ${Date.UTC(2026, 11, 22)}, 300, 300, 0, 0, 300, 0, 0, 0, 1, 0, 1, 0, 1, 1, 0, 0, 1, 1, 0, ${NOW});
    `);
    const d1 = sqliteD1(sqlite);
    const p24 = parsePeriod('24h', 'UTC', NOW);
    assert.equal(await summaryCoverageOk(d1, SITE, p24), true);
    assert.equal(await alertStatsFromSummary(d1, SITE, p24), null);
    const want = await deployedQueries.alerts(d1, SITE, p24);
    const got = await alerts(d1, SITE, p24);
    assert.equal(got.pv, want.pv);
  });

  it('prebuilds 7d+ during the last local hour for the next midnight window', async () => {
    const sqlite = seed();
    sqlite.exec(readFileSync('/workspace/migrations/0024_dash_hour_summaries.sql', 'utf8'));
    const hourIns = sqlite.prepare(`
      INSERT OR IGNORE INTO dash_site_hour (site_id, hour_ts, pageviews, events, conversions, revenue_events,
        clean, suspect, bot, crawler, visits, single_page, bounce_n, bounce_sum, duration_n, visitors,
        converted_visitors, engage_n, updated_at)
      VALUES (?, ?, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, ?)
    `);
    const from = Date.UTC(2026, 11, 16, 0, 0, 0);
    const at2305 = Date.UTC(2026, 11, 23, 23, 5, 0);
    for (let h = from; h < at2305; h += HOUR_MS) hourIns.run(SITE, h, h + HOUR_MS);
    const d1 = sqliteD1(sqlite);
    await refreshSiteDashSummary(d1, SITE, 'UTC', at2305);
    const next7 = sqlite.prepare(
      'SELECT start_ts, end_ts FROM dash_period WHERE site_id=? AND kind=?',
    ).get(SITE, '7d+') as { start_ts: number; end_ts: number } | undefined;
    const cur7 = sqlite.prepare(
      'SELECT start_ts FROM dash_period WHERE site_id=? AND kind=?',
    ).get(SITE, '7d') as { start_ts: number } | undefined;
    assert.ok(next7);
    assert.equal(next7.start_ts, Date.UTC(2026, 11, 17));
    assert.equal(next7.end_ts, Date.UTC(2026, 11, 24));
    if (cur7) assert.equal(cur7.start_ts, Date.UTC(2026, 11, 16));
    const midnight = Date.UTC(2026, 11, 24, 0, 3, 0);
    const p7 = parsePeriod('7d', 'UTC', midnight);
    assert.equal(await summaryCoverageOk(d1, SITE, p7), true);
    assert.ok(await metricsFromSummary(d1, SITE, p7, reportBuckets(p7, 'total')));
  });
});

function copyDashDaysToRollup(db: DatabaseSync) {
  const rows = db.prepare(`
    SELECT day_ts, visitors_all, sessions_all, clean, suspect, bot, crawler, dc, zero, fake, search_ref
    FROM dash_site_day WHERE site_id=?
  `).all(SITE) as Array<{
    day_ts: number; visitors_all: number; sessions_all: number;
    clean: number; suspect: number; bot: number; crawler: number;
    dc: number; zero: number; fake: number; search_ref: number;
  }>;
  const ins = db.prepare(`
    INSERT OR REPLACE INTO rollup_site_daily (
      site_id, day, pv, uv, sessions, clean_count, suspect_count, bot_count, crawler_count,
      dc_pv, zero_pv, fake_pv, search_ref_pv
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const r of rows) {
    const day = new Date(r.day_ts).toISOString().slice(0, 10);
    ins.run(
      SITE, day, r.clean + r.suspect + r.bot + r.crawler, r.visitors_all, r.sessions_all,
      r.clean, r.suspect, r.bot, r.crawler, r.dc, r.zero, r.fake, r.search_ref,
    );
  }
}

function seedBotAlerts(kind: 'ppv' | 'spam'): DatabaseSync {
  const db = seed();
  const sess = db.prepare(`
    INSERT INTO sessions (
      session_id, site_id, visitor_id, entry_page, exit_page, pageviews, is_bounce,
      source, channel, started_at, last_active_at, last_pageview_at, verdict
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const ev = db.prepare(`
    INSERT INTO events_202612 (
      site_id, visitor_id, session_id, ts, event, path, hostname, duration_ms, verdict
    ) VALUES (?, ?, ?, ?, 'pageview', '/', 'ex.com', NULL, ?)
  `);
  for (let i = 0; i < 5; i++) {
    const ts = T0 + (4 + i) * 3600_000;
    sess.run(`s-clean-${i}`, SITE, `v-clean-${i}`, '/', '/', 1, 1, 'google', 'organic', ts, ts, ts, 'clean');
    ev.run(SITE, `v-clean-${i}`, `s-clean-${i}`, ts, 'clean');
  }
  for (let i = 0; i < 95; i++) {
    const ts = T0 + (5 + (i % 10)) * 3600_000 + i * 1000;
    const source = kind === 'spam' ? 'spam-ref' : `bot-${i}`;
    const verdict = i % 7 === 0 ? 'crawler' : 'bot';
    sess.run(`s-bot-${i}`, SITE, `v-bot-${i}`, '/', '/', 1, 1, source, 'referral', ts, ts, ts, verdict);
    ev.run(SITE, `v-bot-${i}`, `s-bot-${i}`, ts, verdict);
  }
  return db;
}

function kpis(rows: { visits?: number; visitors?: number; pageviews?: number; events?: number;
  bounce_rate?: number | null; visit_duration_ms?: number | null; avg_duration_ms?: number | null;
  views_per_visit?: number | null; time_on_page?: number | null; scroll_depth?: number | null }[]) {
  const r = rows[0] ?? {};
  return {
    visits: r.visits ?? 0,
    visitors: r.visitors ?? 0,
    pageviews: r.pageviews ?? 0,
    events: r.events ?? 0,
    bounce_rate: r.bounce_rate ?? null,
    visit_duration_ms: r.visit_duration_ms ?? null,
    avg_duration_ms: r.avg_duration_ms ?? null,
    views_per_visit: r.views_per_visit ?? null,
    time_on_page: r.time_on_page ?? null,
    scroll_depth: r.scroll_depth ?? null,
  };
}
