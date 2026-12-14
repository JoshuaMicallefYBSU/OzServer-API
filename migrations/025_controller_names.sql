-- Each controller's name, as VATSIM's data feed gives it while they are connected (sessions.ts):
-- one row per CID, kept up to date, so anything listing controllers - the console's All
-- controllers tab (routes/event-controllers.ts) - can show who they are, their earlier connections
-- included. A controller not seen connected since this was added has no row, and is shown by CID.
CREATE TABLE IF NOT EXISTS controller_names (
  cid integer PRIMARY KEY,
  name text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
