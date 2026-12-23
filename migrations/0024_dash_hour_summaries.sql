-- Hourly dashboard summaries so unfiltered overview / timeseries / breakdown
-- reads do not scan raw events. hour_ts is the UTC ms of the local hour start,
-- aligned the same way as reportBuckets (tzOffsetMs at that instant).
-- Period UV is COUNT(DISTINCT visitor_id) from dash_uv_hour / dash_dim_uv,
-- never SUM of per-hour distinct counts.
--
-- Do not apply this to production until the API + cron that read and refresh
-- these tables are deployed together. This file is the migration only.

CREATE TABLE IF NOT EXISTS dash_site_hour (
  site_id         TEXT NOT NULL,
  hour_ts         INTEGER NOT NULL,
  pageviews       INTEGER NOT NULL DEFAULT 0,
  events          INTEGER NOT NULL DEFAULT 0,
  conversions     INTEGER NOT NULL DEFAULT 0,
  revenue_usd     REAL DEFAULT 0,
  clean           INTEGER NOT NULL DEFAULT 0,
  suspect         INTEGER NOT NULL DEFAULT 0,
  bot             INTEGER NOT NULL DEFAULT 0,
  crawler         INTEGER NOT NULL DEFAULT 0,
  dwell_ms        INTEGER NOT NULL DEFAULT 0,
  dwell_sessions  INTEGER NOT NULL DEFAULT 0,
  scroll_sum      INTEGER NOT NULL DEFAULT 0,
  scroll_n        INTEGER NOT NULL DEFAULT 0,
  updated_at      INTEGER,
  PRIMARY KEY (site_id, hour_ts)
);

CREATE TABLE IF NOT EXISTS dash_uv_hour (
  site_id     TEXT NOT NULL,
  hour_ts     INTEGER NOT NULL,
  visitor_id  TEXT NOT NULL,
  PRIMARY KEY (site_id, hour_ts, visitor_id)
);
CREATE INDEX IF NOT EXISTS idx_dash_uv_hour_vid ON dash_uv_hour(site_id, visitor_id, hour_ts);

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

CREATE TABLE IF NOT EXISTS dash_dim_hour (
  site_id       TEXT NOT NULL,
  hour_ts       INTEGER NOT NULL,
  dim           TEXT NOT NULL,
  key           TEXT NOT NULL,
  pageviews     INTEGER NOT NULL DEFAULT 0,
  events        INTEGER NOT NULL DEFAULT 0,
  conversions   INTEGER NOT NULL DEFAULT 0,
  revenue       REAL DEFAULT 0,
  revenue_usd   REAL DEFAULT 0,
  currency      TEXT,
  sales         INTEGER NOT NULL DEFAULT 0,
  pv_clean      INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (site_id, hour_ts, dim, key)
);

CREATE TABLE IF NOT EXISTS dash_dim_uv (
  site_id     TEXT NOT NULL,
  hour_ts     INTEGER NOT NULL,
  dim         TEXT NOT NULL,
  key         TEXT NOT NULL,
  visitor_id  TEXT NOT NULL,
  PRIMARY KEY (site_id, hour_ts, dim, key, visitor_id)
);
CREATE INDEX IF NOT EXISTS idx_dash_dim_uv_lookup ON dash_dim_uv(site_id, dim, hour_ts, key);

CREATE TABLE IF NOT EXISTS dash_engage_hour (
  site_id      TEXT NOT NULL,
  hour_ts      INTEGER NOT NULL,
  session_id   TEXT NOT NULL,
  dwell_ms     INTEGER NOT NULL DEFAULT 0,
  scroll_max   INTEGER,
  PRIMARY KEY (site_id, hour_ts, session_id)
);

CREATE TABLE IF NOT EXISTS dash_summary_meta (
  site_id      TEXT PRIMARY KEY,
  filled_from  INTEGER NOT NULL,
  filled_to    INTEGER NOT NULL,
  updated_at   INTEGER
);
