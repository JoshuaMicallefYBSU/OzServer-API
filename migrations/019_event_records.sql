-- Recordings of the live network during VATPAC events, for the website's /records replay
-- (records.ts, routes/records.ts).
--
-- record_events is VATSIM's own list of the division's events (my.vatsim.net), kept after an
-- event drops off that list so its recording can still be found. While any event's window is open
-- (from RECORD_LEAD_MINUTES before it starts to RECORD_TRAIL_MINUTES after it ends) a frame is
-- written every RECORD_INTERVAL_SECONDS. Frames belong to no event: one timeline, read through each
-- event's window, so two events running at once share their frames.

CREATE TABLE IF NOT EXISTS record_events (
  id integer PRIMARY KEY,                 -- my.vatsim.net's event id
  name text NOT NULL,
  link text,
  banner text,
  short_description text,
  start_time timestamptz NOT NULL,
  end_time timestamptz NOT NULL,
  airports text[] NOT NULL DEFAULT '{}',
  organisers jsonb NOT NULL DEFAULT '[]',
  -- When VATSIM's list last had it. An event not yet started that the list stops naming was
  -- cancelled, and is deleted; one that has started is kept whatever the list says.
  listed_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS record_events_start_idx ON record_events (start_time);

-- What changes seldom, stored once and referred to by id from every frame that has it: each
-- flight's record (all of it but what moves), its route's geometry, the sector picture (/map/ops),
-- the controller list (/map/controllers), every ATIS and the Arrival Lists. hash is a SHA-1 of the JSON.
CREATE TABLE IF NOT EXISTS record_blobs (
  id bigserial PRIMARY KEY,
  hash text NOT NULL UNIQUE,
  data jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- One snapshot of the live network. aircraft holds one array per flight, in the order
-- records.ts AIRCRAFT_COLUMNS gives: callsign, what moves (position, level, speed...), and
-- the ids of its details and route in record_blobs.
CREATE TABLE IF NOT EXISTS record_frames (
  at timestamptz PRIMARY KEY,
  ops bigint NOT NULL,
  controllers bigint NOT NULL,
  atis bigint NOT NULL,
  arrivals bigint NOT NULL,
  aircraft jsonb NOT NULL
);
