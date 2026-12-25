-- How much each API endpoint is used, for the website's /console (Traffic): requests and bytes by
-- the hour (traffic.ts). The endpoint is the route's own pattern ("GET /api/v1/fdr/:callsign"),
-- never the address asked for, so nothing here says who called or about what.
CREATE TABLE IF NOT EXISTS api_traffic (
  hour timestamptz NOT NULL,
  endpoint text NOT NULL,
  hits bigint NOT NULL DEFAULT 0,
  -- Bodies only, before compression: received in requests, and sent in answers.
  bytes_in bigint NOT NULL DEFAULT 0,
  bytes_out bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (hour, endpoint)
);
