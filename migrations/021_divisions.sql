-- The VATSIM divisions OzServer's regions belong to (regions.ts), each with the short code its
-- public stats are served under: api.ozserver.org/stats/{code} (routes/divisions.ts). The code is
-- set in the website's /console (Divisions) and kept upper case.
CREATE TABLE IF NOT EXISTS divisions (
  region text PRIMARY KEY,
  name text NOT NULL,
  code text NOT NULL UNIQUE,
  updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO divisions (region, name, code) VALUES
  ('australia', 'VATPAC', 'PAC'),
  ('new-zealand', 'VATNZ', 'NZ'),
  ('mexico', 'VATMEX', 'MEX')
ON CONFLICT (region) DO NOTHING;
