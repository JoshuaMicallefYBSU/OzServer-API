-- Every controller connection OzServer tracks on the live network, for the website's /my-stats: each
-- controller sees their own and nobody else's (routes/sessions.ts). Written by sessions.ts every
-- SESSION_INTERVAL_SECONDS from the VATSIM feed - plugin or not - and kept.
--
-- One row per connection: VATSIM's logon_time tells a reconnect from the same session carrying on.
CREATE TABLE IF NOT EXISTS controller_sessions (
  id bigserial PRIMARY KEY,
  cid integer NOT NULL,
  callsign text NOT NULL,
  -- VATPAC, VATNZ or VATMEX: from the region of the sector the callsign names (regions.ts), or null.
  division text,
  -- VATSIM's numbers, as the feed gave them when last seen: rating 5 is C1, facility 6 is CTR.
  rating integer,
  facility integer,
  logon_at timestamptz NOT NULL,
  last_seen_at timestamptz NOT NULL,
  -- Ran the OzServer plugin at some point in the connection.
  plugin boolean NOT NULL DEFAULT false,
  -- Sector names held on OzServer or worked as vatSys saw it (network_controllers), in the order first seen.
  sectors jsonb NOT NULL DEFAULT '[]',
  -- Tags held for a minute or more, each counted once (controller_session_tags.counted_at).
  tags_controlled integer NOT NULL DEFAULT 0,
  -- Most tags held at one time.
  peak_tags integer NOT NULL DEFAULT 0,
  -- Tags handed straight from this connection to another controller, and to it from one: the
  -- tracking controller changing between two passes (sessions.ts).
  handoffs_out integer NOT NULL DEFAULT 0,
  handoffs_in integer NOT NULL DEFAULT 0,
  UNIQUE (cid, callsign, logon_at)
);
CREATE INDEX IF NOT EXISTS controller_sessions_cid ON controller_sessions (cid, logon_at DESC);
CREATE INDEX IF NOT EXISTS controller_sessions_seen ON controller_sessions (last_seen_at);

-- Each flight a session has held, for counting it once it has been held a minute. first_seen_at
-- starts again when the tag comes back after a gap (handed away and back, say).
CREATE TABLE IF NOT EXISTS controller_session_tags (
  session_id bigint NOT NULL REFERENCES controller_sessions (id) ON DELETE CASCADE,
  flight text NOT NULL,
  first_seen_at timestamptz NOT NULL,
  last_seen_at timestamptz NOT NULL,
  counted_at timestamptz,
  PRIMARY KEY (session_id, flight)
);
