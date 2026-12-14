-- A flight its controller's plugin has stopped reporting (handed on, out of range, or the plugin
-- restarted and has yet to pick its tag back up) is marked released rather than deleted: the
-- console no longer shows it, but the leg being timed - the waypoint, vatSys's estimate for it and
-- the last result - is kept for whoever reports the flight next (routes/tas.ts). Maintenance still
-- removes rows nobody has reported for 10 minutes.
ALTER TABLE tas_checks ADD COLUMN IF NOT EXISTS released_at timestamptz;
