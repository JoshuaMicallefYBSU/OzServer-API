-- Each tracked flight's TAS check, as the plugin of the controller tracking it reports it
-- (TasMonitor; routes/tas.ts): whether it is flying the TAS it filed, judged from vatSys's
-- estimates against the times it passes its waypoints. Read by the website's /console (TAS).
-- One row per flight; a flight handed to another controller is reported by their plugin from then.
CREATE TABLE IF NOT EXISTS tas_checks (
  server text NOT NULL,
  callsign text NOT NULL,
  reported_by_cid integer NOT NULL,
  reported_by_callsign text NOT NULL,
  data jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (server, callsign)
);
CREATE INDEX IF NOT EXISTS tas_checks_updated ON tas_checks (updated_at);
