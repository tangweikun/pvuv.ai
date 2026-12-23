# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/) (pre-1.0: minor versions may include
breaking changes, always with a D1 migration and upgrade notes in
[`DEPLOY.md`](https://github.com/qiayue/pvuv.ai/blob/main/DEPLOY.md)).

## [Unreleased]

### Analytics
- Dashboard overview, timeseries and breakdown queries use a D1 read session
  (`withSession('first-unconstrained')`) so they can hit replicas once read
  replication is enabled on `pvuv-db`. Writes and auth stay on the primary
  binding. Enable replication in the D1 settings UI — it is not turned on by
  this change.
- 45-second server-side cache for overview / timeseries / breakdown, keyed by
  site and query string after auth. Realtime stays live. Failed responses are
  not cached.
- Sites without leftover tab-scoped sessions skip the epoch-wide event scan
  and visit reconstruction; source / country / device breakdowns without an
  event-level filter read visit metrics from `sessions`. Visits still follow
  the old `normal` CTE: any non-engagement, non-identify, non-bot event
  (including `form_start` with no pageview). Session `verdict` is not the
  visit test. `entry_page` / `exit_page` stay first/last pageview. Candidate
  sessions still load ordinary events from their own `started_at`, so a visit
  that crosses the period start keeps its original bucket, pageview count, and
  entry page. Fast-path `entry_page` / `exit_page` filters compare `visit_no`
  to 0 instead of `raw.visit_no`, which does not exist.
- Period and session-history event scans walk `idx_ev*_site_ts` (`site_id`,
  `ts`) once, then keep candidate rows with `session_id IN (SELECT … FROM
  candidates)`. They do not INNER JOIN candidates onto that index or onto
  eligible event rows: without `sqlite_stat1`, D1 can put candidates outer
  and repeat the scan once per session (quadratic on browser/goal). Lookback
  is the candidate's real `started_at` (not a one-day cap) so long-lived
  sessions keep their events. Visit assembly still requires `e.ts >=
  c.started_at`. Tab reconstruction still uses the session index.
- Unfiltered overview, timeseries (including `metric=uv`), page, source,
  country, browser, goals, and the other dashboard breakdowns read hourly
  `dash_*` summary tables instead of scanning raw events. Period UV for
  today / yesterday / 7d / 30d is stored on `dash_period` (from
  `dash_uv_day`, not a scan of every visitor-hour on load) and is never a
  sum of hourly distinct counts. Unfiltered reads aggregate in SQL for one
  dimension at a time (`dash_dim_*` PK is `(site_id, dim, hour_ts, …)`;
  calendar cards read `dash_period_dim`). Daily `rollup_*` tables are not
  used for those cards. Filtered views and missing coverage fall back to
  the live path. Summaries refresh on the existing hourly cron
  (`5 * * * *`, at minute 5). Each D1 transaction rewrites one local hour:
  engagement events are not staged (they write `dash_engage_hour` from
  `events` directly); dims are per-`INSERT`, not `json_each` unpivot.
  `SELECT MIN(started_at)` uses `idx_sess_site_last_active`. The current
  local day (up to 24 hours) fills in one cron as sequential 1-hour
  batches; after today is filled, up to 22 older hours fill per run so
  7d/30d history can catch up without a multi-hour write. 7d/30d cubes
  rebuild when their window moves or a history hour in that window is
  filled, not on every `:05`. Dim deletes use `(site_id, hour_ts)`
  indexes. Closed hours stay serveable between `:00` and `:05`; a closed
  hour only written for the first ~5 minutes is rewritten if a later cron
  is missed. Hourly timeseries read `dash_site_hour` (including
  `visitors`); 7d/30d day charts read `dash_site_day`. Period totals count
  `dash_visit` once with `last` bounded (`last>=? AND last<? AND first<?`)
  at refresh time, not per dashboard card. 40-day retention; visitor-hour
  grains keep 25h for rolling `24h`. Today's numbers can lag up to about
  65 minutes. After 0024, the first hourly cron is enough for unfiltered
  `period=today` (after `:05`; `00:00`–`00:04` UTC still live, small
  volume). `24h` needs the 25h window. 7d needs ~7 further hourly crons
  of history; 30d ~31 (history starts at today-30d 00:00, up to 743h). Cron UV-day merges bind `hour_ts=?` (PK seek, not
  `json_each` over stored history). Session lookback has `last_active_at<?`.
  Cubes stage into `kind*` and swap in one transaction so breakdowns are
  never half-built. Today cubes still require `start_ts` to match (no
  yesterday cards on the new UTC day). 7d/30d totals count overlapping
  `dash_visit` rows and session engagement once, not a sum of daily visits
  or `engage_n`. Bounce/duration use `metric_start` in the period.
  `time_on_page` is `COUNT(dwell)` (scroll-only sessions are excluded).
  Recent `dash_uv_day` rows are deleted and rebuilt so re-verdicted bots
  drop out. Yesterday cubes keep rebuilding for 3h after midnight. Rolling
  `24h` uses an hour-aligned cube when the hot window is already filled;
  otherwise complete hours read `dash_site_hour` and only the leading
  fragment scans visitor grains. Cube visit joins `CAST(COALESCE(...) AS TEXT)`
  so referrer/source/channel/country/device get `SEARCH vis/bnc USING
  AUTOMATIC COVERING INDEX` (NONE affinity otherwise nested-scans). Today's
  `dash_uv_day` is `INSERT OR IGNORE` from rewritten hours plus a
  stale-visitor delete, not a full-day rewrite. 24h/7d cubes rebuild once
  their hours are covered (only 30d skips while many history gaps remain).
  24h cubes stay readable at `:00`–`:05` via the previous hour. Yesterday
  at `00:00`–`00:04` reuses the `today` cube for the day that just ended.
  7d/30d do not reuse a previous-calendar cube (that window is shifted by
  one day). The last local-hour cron writes `7d+`/`30d+` for
  `[today-6d, today+1d)` / `[today-29d, today+1d)` and midnight reads them
  only when `start_ts` matches, so overview/alerts stay on the right days
  without scanning `dash_visit` / `dash_uv_day`. A cube whose `start_ts`
  does not match is never served. 24h alerts require the hybrid
  yesterday+today hour range to be complete, not only the rolling 25h
  window. Unfiltered quality reads
  `dash_site_*` / `dash_flag_hour`; 24h quality is the rolling 24h hour
  window, not yesterday+today. Unfiltered alerts read `dash_period` (or a
  SUM of at most 30 `dash_site_day` rows plus `dash_alert_source_*`): cron
  stores all-verdict `visitors_all` / `sessions_all` / `single_page_all` and
  per-source session counts keyed by `sessions.started_at`, including bots.
  7d/30d `visitors_all` is the sum of daily UVs (4689980 `siteAggHybrid`),
  not COUNT(DISTINCT) across the window. 24h alert PV/UV is yesterday's
  full local day plus today; bounce / top source stay on the rolling 24h
  hour window. Today alerts/quality stay on dash_* at `00:00`–`00:04` only
  if yesterday's last hour exists. Uncovered yesterday/7d/30d and custom
  ranges older than retention fall back to the 4689980 path, not zeros.
  Dashboard alert SELECTs do not scan `sessions` or `dash_uv_all_*`.
  `pruneDash` deletes exact staging kinds, not `kind LIKE '%*'`.
- Dashboard loads fetch overview first, then the chart and primary cards,
  then country/browser/goals, then quality and alerts (`insightsReady`
  waits for that third wave, not only for page).
- Migration `0023_sessions_last_active_index.sql` adds
  `sessions(site_id, last_active_at)` so period windows do not scan a site's
  full session history. Migration `0024_dash_hour_summaries.sql` adds the
  hourly summary tables. Apply with `npm run db:migrate:remote` when you are
  ready; this release does not apply them for you.

## [0.1.0] — 2026-11-03

First open-source release: a self-hosted, Cloudflare Workers + D1 deployment of
pvuv.ai.

### Analytics
- Multi-site / multi-subdomain PV/UV, top pages, entry pages, referrers, full UTM
  set and click IDs, GA4-style channel groups.
- Sessions, engagement-based bounce rate, true dwell time, visitor journeys.
- Custom events with revenue, funnels with friction signals, segments,
  drop-off drill-down and saved funnels.
- Core Web Vitals, periodic behaviour reporting (`page_pulse`), frustration /
  error / form signals.
- Public share links for read-only dashboards.

### Invalid-traffic detection
- Per-hit 0–100 score, verdict (`clean` / `suspect` / `bot` / `crawler`) and
  signal bit flags.
- Client signals, transport fingerprint, declared AI-agent classification,
  pointer-dynamics scoring, scroll-vs-pointer interaction, session-drift
  detection.
- Daily batch analysis: population clusters, bipartite graph propagation,
  one-shot farm detection on network/transport keys, conversion-timing analysis.
- Shadow (record-only) mode for previewing blocking before enforcing it.

### Platform
- Workers: `ingest`, `consumer`, `api`, `console`, `cron`, optional `proxy`.
- 21 D1 migrations (`migrations/0001`–`0021`), D1 retention trims and a
  storage panel.
- Console: tabbed dashboard loaded on demand, first-run onboarding, mobile
  record cards, UI in 7 languages (English, 中文, 日本語, 한국어, Deutsch,
  Français, Español).
- API tokens, CLI (`cli/pvuv.mjs`) and MCP server (`mcp/`); see
  [`docs/API.md`](https://github.com/qiayue/pvuv.ai/blob/main/docs/API.md).
- Optional Cloudflare edge-request pull (opt-in, observation only).
- Deployment guides in English and Chinese: [`DEPLOY.md`](https://github.com/qiayue/pvuv.ai/blob/main/DEPLOY.md),
  [`DEPLOY.zh-CN.md`](https://github.com/qiayue/pvuv.ai/blob/main/DEPLOY.zh-CN.md).

### Requirements
- Node.js 22+ (required by wrangler 4), a Cloudflare account on the Workers
  Paid plan, and a domain on Cloudflare DNS.

### Known limitations
- Revenue is aggregated in USD only; events in other currencies are stored but
  not yet converted.
- `identify()` records the user ↔ visitor link, but nothing merges visitors
  across devices yet; there are no multi-touch attribution models.
- AI reports are on demand only (no scheduled reports), and anomalies have no
  review/dismiss UI.
- The expensive client checks (WebGL/canvas fingerprint) are not collected, so
  the fingerprint blocklist and cross-site fingerprint clusters stay dormant.
- Old monthly partitions are dropped by retention, not archived.

[0.1.0]: https://github.com/qiayue/pvuv.ai/releases/tag/v0.1.0
