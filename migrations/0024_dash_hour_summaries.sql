-- Hourly dashboard summaries so unfiltered overview / timeseries / breakdown
-- reads do not scan raw events. hour_ts is the UTC ms of the local hour start,
-- aligned the same way as reportBuckets (tzOffsetMs at that instant).
-- Period UV is COUNT(DISTINCT visitor_id) from dash_uv_day (calendar) /
-- dash_uv_hour (rolling 24h), never SUM of per-hour distinct counts.
-- Dashboard cards read dash_period / dash_period_dim / dash_site_day /
-- dash_site_hour, not visitor-hour grains.
--
-- PK order on dash_dim_* is (site_id, dim, hour_ts, ...) so a lookup for one
-- dimension cannot scan the other dimensions (without sqlite_stat1 SQLite
-- follows the PRIMARY KEY).
--
-- Do not apply this to production until the API + cron that read and refresh
-- these tables are deployed together. This file is the migration only.

CREATE TABLE IF NOT EXISTS dash_site_hour (
  site_id         TEXT NOT NULL,
  hour_ts         INTEGER NOT NULL,
  pageviews       INTEGER NOT NULL DEFAULT 0,
  events          INTEGER NOT NULL DEFAULT 0,
  conversions     INTEGER NOT NULL DEFAULT 0,
  revenue_usd     REAL,
  revenue_events  INTEGER NOT NULL DEFAULT 0,
  clean           INTEGER NOT NULL DEFAULT 0,
  suspect         INTEGER NOT NULL DEFAULT 0,
  bot             INTEGER NOT NULL DEFAULT 0,
  crawler         INTEGER NOT NULL DEFAULT 0,
  dc              INTEGER NOT NULL DEFAULT 0,
  zero            INTEGER NOT NULL DEFAULT 0,
  fake            INTEGER NOT NULL DEFAULT 0,
  search_ref      INTEGER NOT NULL DEFAULT 0,
  visits          INTEGER NOT NULL DEFAULT 0,
  single_page     INTEGER NOT NULL DEFAULT 0,
  bounce_n        INTEGER NOT NULL DEFAULT 0,
  bounce_sum      INTEGER NOT NULL DEFAULT 0,
  duration_n      INTEGER NOT NULL DEFAULT 0,
  duration_sum    INTEGER,
  visitors        INTEGER NOT NULL DEFAULT 0,
  converted_visitors INTEGER NOT NULL DEFAULT 0,
  engage_n        INTEGER NOT NULL DEFAULT 0,
  engage_sum      INTEGER,
  visitors_all    INTEGER NOT NULL DEFAULT 0,
  sessions_all    INTEGER NOT NULL DEFAULT 0,
  single_page_all INTEGER NOT NULL DEFAULT 0,
  updated_at      INTEGER,
  PRIMARY KEY (site_id, hour_ts)
);

CREATE TABLE IF NOT EXISTS dash_uv_hour (
  site_id     TEXT NOT NULL,
  hour_ts     INTEGER NOT NULL,
  visitor_id  TEXT NOT NULL,
  PRIMARY KEY (site_id, hour_ts, visitor_id)
);

-- All-verdict pageview visitors (including bot/crawler) so alerts' pages/visitor
-- matches 4689980. dash_uv_hour stays eligible-only for overview UV.
CREATE TABLE IF NOT EXISTS dash_uv_all_hour (
  site_id     TEXT NOT NULL,
  hour_ts     INTEGER NOT NULL,
  visitor_id  TEXT NOT NULL,
  PRIMARY KEY (site_id, hour_ts, visitor_id)
);

CREATE TABLE IF NOT EXISTS dash_visit (
  site_id          TEXT NOT NULL,
  session_id       TEXT NOT NULL,
  visit_no         INTEGER NOT NULL DEFAULT 0,
  first            INTEGER NOT NULL,
  last             INTEGER NOT NULL,
  pv               INTEGER NOT NULL DEFAULT 0,
  entry            TEXT,
  exit             TEXT,
  visitor_id       TEXT NOT NULL,
  source           TEXT,
  country          TEXT,
  device           TEXT,
  channel          TEXT,
  campaign         TEXT,
  medium           TEXT,
  referrer         TEXT,
  metric_start     INTEGER,
  metric_duration  INTEGER,
  metric_bounce    INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (site_id, session_id, visit_no)
);
CREATE INDEX IF NOT EXISTS idx_dash_visit_span ON dash_visit(site_id, last, first);
CREATE INDEX IF NOT EXISTS idx_dash_visit_metric ON dash_visit(site_id, metric_start);

-- dim before hour_ts so WHERE site_id=? AND dim=? AND hour_ts BETWEEN uses the PK
-- without sqlite_stat1 (the old (site_id, hour_ts, dim, key) PK scanned every dim).
CREATE TABLE IF NOT EXISTS dash_dim_hour (
  site_id       TEXT NOT NULL,
  dim           TEXT NOT NULL,
  hour_ts       INTEGER NOT NULL,
  key           TEXT NOT NULL,
  pageviews     INTEGER NOT NULL DEFAULT 0,
  events        INTEGER NOT NULL DEFAULT 0,
  conversions   INTEGER NOT NULL DEFAULT 0,
  revenue       REAL,
  revenue_usd   REAL,
  currency      TEXT,
  sales         INTEGER NOT NULL DEFAULT 0,
  pv_clean      INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (site_id, dim, hour_ts, key)
);
-- Hour-range deletes (cron rewrite / retention) cannot use the dim-first PK
-- without a dim predicate; this index keeps those deletes from scanning the
-- site's whole 40-day history.
CREATE INDEX IF NOT EXISTS idx_dash_dim_hour_site_hour ON dash_dim_hour(site_id, hour_ts);

CREATE TABLE IF NOT EXISTS dash_dim_uv (
  site_id     TEXT NOT NULL,
  dim         TEXT NOT NULL,
  hour_ts     INTEGER NOT NULL,
  key         TEXT NOT NULL,
  visitor_id  TEXT NOT NULL,
  PRIMARY KEY (site_id, dim, hour_ts, key, visitor_id)
);
CREATE INDEX IF NOT EXISTS idx_dash_dim_uv_site_hour ON dash_dim_uv(site_id, hour_ts);

CREATE TABLE IF NOT EXISTS dash_engage_hour (
  site_id      TEXT NOT NULL,
  hour_ts      INTEGER NOT NULL,
  session_id   TEXT NOT NULL,
  path         TEXT NOT NULL DEFAULT '',
  dwell_ms     INTEGER,
  scroll_max   INTEGER,
  PRIMARY KEY (site_id, hour_ts, session_id, path)
);

-- Scratch table for one site's refresh window. Filled once from events, then
-- all dash_* aggregates are derived from it so cron does not rescan events
-- once per dimension.
CREATE TABLE IF NOT EXISTS dash_stage_event (
  site_id      TEXT NOT NULL,
  hour_ts      INTEGER NOT NULL,
  id           INTEGER,
  visitor_id   TEXT,
  session_id   TEXT,
  ts           INTEGER NOT NULL,
  event        TEXT NOT NULL,
  path         TEXT,
  verdict      TEXT,
  duration_ms  INTEGER,
  scroll_depth INTEGER,
  browser      TEXT,
  os           TEXT,
  region       TEXT,
  city         TEXT,
  utm_source   TEXT,
  utm_term     TEXT,
  utm_content  TEXT,
  ft_source    TEXT,
  ft_medium    TEXT,
  ft_campaign  TEXT,
  bot_flags    INTEGER NOT NULL DEFAULT 0,
  ref_domain   TEXT,
  revenue_usd  REAL,
  revenue      REAL,
  currency     TEXT,
  source       TEXT,
  country      TEXT,
  device_type  TEXT,
  channel      TEXT,
  campaign     TEXT,
  medium       TEXT,
  referrer     TEXT
);
CREATE INDEX IF NOT EXISTS idx_dash_stage_site_hour ON dash_stage_event(site_id, hour_ts);

-- One row per visitor per local calendar day so period UV is COUNT(*) /
-- COUNT(DISTINCT) over days, not every visitor-hour. Cron writes dash_period /
-- dash_period_dim from these; dashboard cards do not scan the visitor grains.
CREATE TABLE IF NOT EXISTS dash_uv_day (
  site_id     TEXT NOT NULL,
  day_ts      INTEGER NOT NULL,
  visitor_id  TEXT NOT NULL,
  PRIMARY KEY (site_id, day_ts, visitor_id)
);
CREATE TABLE IF NOT EXISTS dash_uv_all_day (
  site_id     TEXT NOT NULL,
  day_ts      INTEGER NOT NULL,
  visitor_id  TEXT NOT NULL,
  PRIMARY KEY (site_id, day_ts, visitor_id)
);
CREATE TABLE IF NOT EXISTS dash_dim_uv_day (
  site_id     TEXT NOT NULL,
  dim         TEXT NOT NULL,
  day_ts      INTEGER NOT NULL,
  key         TEXT NOT NULL,
  visitor_id  TEXT NOT NULL,
  PRIMARY KEY (site_id, dim, day_ts, key, visitor_id)
);
CREATE INDEX IF NOT EXISTS idx_dash_dim_uv_day_site_day ON dash_dim_uv_day(site_id, day_ts);
CREATE INDEX IF NOT EXISTS idx_dash_dim_uv_day_vis ON dash_dim_uv_day(site_id, day_ts, visitor_id);

-- Per-hour bot-flag tallies for the quality evidence panel (one row per flag
-- that fired). 7d/30d quality reads these instead of scanning raw pageviews.
CREATE TABLE IF NOT EXISTS dash_flag_hour (
  site_id  TEXT NOT NULL,
  hour_ts  INTEGER NOT NULL,
  flag     TEXT NOT NULL,
  n        INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (site_id, hour_ts, flag)
);

CREATE TABLE IF NOT EXISTS dash_site_day (
  site_id            TEXT NOT NULL,
  day_ts             INTEGER NOT NULL,
  pageviews          INTEGER NOT NULL DEFAULT 0,
  events             INTEGER NOT NULL DEFAULT 0,
  conversions        INTEGER NOT NULL DEFAULT 0,
  revenue_usd        REAL,
  revenue_events     INTEGER NOT NULL DEFAULT 0,
  clean              INTEGER NOT NULL DEFAULT 0,
  suspect            INTEGER NOT NULL DEFAULT 0,
  bot                INTEGER NOT NULL DEFAULT 0,
  crawler            INTEGER NOT NULL DEFAULT 0,
  dc                 INTEGER NOT NULL DEFAULT 0,
  zero               INTEGER NOT NULL DEFAULT 0,
  fake               INTEGER NOT NULL DEFAULT 0,
  search_ref         INTEGER NOT NULL DEFAULT 0,
  visits             INTEGER NOT NULL DEFAULT 0,
  single_page        INTEGER NOT NULL DEFAULT 0,
  bounce_n           INTEGER NOT NULL DEFAULT 0,
  bounce_sum         INTEGER NOT NULL DEFAULT 0,
  duration_n         INTEGER NOT NULL DEFAULT 0,
  duration_sum       INTEGER,
  visitors           INTEGER NOT NULL DEFAULT 0,
  converted_visitors INTEGER NOT NULL DEFAULT 0,
  engage_n           INTEGER NOT NULL DEFAULT 0,
  engage_sum         INTEGER,
  visitors_all       INTEGER NOT NULL DEFAULT 0,
  sessions_all       INTEGER NOT NULL DEFAULT 0,
  single_page_all    INTEGER NOT NULL DEFAULT 0,
  updated_at         INTEGER,
  PRIMARY KEY (site_id, day_ts)
);

-- All-verdict session counts by source (sessions.started_at), including bots.
CREATE TABLE IF NOT EXISTS dash_alert_source_hour (
  site_id  TEXT NOT NULL,
  hour_ts  INTEGER NOT NULL,
  source   TEXT NOT NULL,
  n        INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (site_id, hour_ts, source)
);
CREATE TABLE IF NOT EXISTS dash_alert_source_day (
  site_id  TEXT NOT NULL,
  day_ts   INTEGER NOT NULL,
  source   TEXT NOT NULL,
  n        INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (site_id, day_ts, source)
);

CREATE TABLE IF NOT EXISTS dash_period (
  site_id            TEXT NOT NULL,
  kind               TEXT NOT NULL,
  start_ts           INTEGER NOT NULL,
  end_ts             INTEGER NOT NULL,
  pageviews          INTEGER NOT NULL DEFAULT 0,
  events             INTEGER NOT NULL DEFAULT 0,
  conversions        INTEGER NOT NULL DEFAULT 0,
  revenue_usd        REAL,
  revenue_events     INTEGER NOT NULL DEFAULT 0,
  clean              INTEGER NOT NULL DEFAULT 0,
  suspect            INTEGER NOT NULL DEFAULT 0,
  bot                INTEGER NOT NULL DEFAULT 0,
  crawler            INTEGER NOT NULL DEFAULT 0,
  visits             INTEGER NOT NULL DEFAULT 0,
  single_page        INTEGER NOT NULL DEFAULT 0,
  bounce_n           INTEGER NOT NULL DEFAULT 0,
  bounce_sum         INTEGER NOT NULL DEFAULT 0,
  duration_n         INTEGER NOT NULL DEFAULT 0,
  duration_sum       INTEGER,
  visitors           INTEGER NOT NULL DEFAULT 0,
  converted_visitors INTEGER NOT NULL DEFAULT 0,
  engage_n           INTEGER NOT NULL DEFAULT 0,
  engage_sum         INTEGER,
  dc                 INTEGER NOT NULL DEFAULT 0,
  zero               INTEGER NOT NULL DEFAULT 0,
  fake               INTEGER NOT NULL DEFAULT 0,
  search_ref         INTEGER NOT NULL DEFAULT 0,
  visitors_all       INTEGER NOT NULL DEFAULT 0,
  sessions_all       INTEGER NOT NULL DEFAULT 0,
  single_page_all    INTEGER NOT NULL DEFAULT 0,
  alert_source       TEXT,
  alert_source_n     INTEGER NOT NULL DEFAULT 0,
  updated_at         INTEGER,
  PRIMARY KEY (site_id, kind)
);

CREATE TABLE IF NOT EXISTS dash_period_dim (
  site_id     TEXT NOT NULL,
  kind        TEXT NOT NULL,
  dim         TEXT NOT NULL,
  key         TEXT NOT NULL,
  uv          INTEGER NOT NULL DEFAULT 0,
  pageviews   INTEGER NOT NULL DEFAULT 0,
  events      INTEGER NOT NULL DEFAULT 0,
  pv_clean    INTEGER NOT NULL DEFAULT 0,
  sales       INTEGER NOT NULL DEFAULT 0,
  revenue     REAL,
  revenue_usd REAL,
  currency    TEXT,
  visits      INTEGER,
  visit_uv    INTEGER,
  bounce_n    INTEGER NOT NULL DEFAULT 0,
  bounce_sum  INTEGER NOT NULL DEFAULT 0,
  duration_n  INTEGER NOT NULL DEFAULT 0,
  duration_sum INTEGER,
  dwell_sum   INTEGER,
  dwell_n     INTEGER NOT NULL DEFAULT 0,
  scroll_sum  INTEGER,
  scroll_n    INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (site_id, kind, dim, key)
);
