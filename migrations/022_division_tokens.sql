-- Keys a division is given to read its controllers' own figures: api.ozserver.org/stats/{code}/cid/{cid}
-- and /stats/{code}/all-controllers name people by CID, so they need one of that division's keys
-- (routes/divisions.ts). Made and revoked in the website's /console (Divisions).
--
-- Only a hash is kept: the key itself is shown once, when it is made. prefix is its first
-- characters, so a key can be recognised in the list.
CREATE TABLE IF NOT EXISTS division_tokens (
  id bigserial PRIMARY KEY,
  region text NOT NULL REFERENCES divisions (region) ON DELETE CASCADE,
  label text NOT NULL,
  token_hash text NOT NULL UNIQUE,
  prefix text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  revoked_at timestamptz
);
CREATE INDEX IF NOT EXISTS division_tokens_region ON division_tokens (region);
