-- Candidate dashboard queries filter sessions by site, started_at < period end,
-- and last_active_at >= period start. idx_sess_site is (site_id, started_at),
-- so a "today" window still walked every historical session for the site.
-- (site_id, last_active_at) lets SQLite start from recently-active rows.
CREATE INDEX IF NOT EXISTS idx_sess_site_last_active ON sessions(site_id, last_active_at);
