-- /map/aircraft looks up two aerodromes for every flight, to place it in a region (routes/map.ts).
CREATE INDEX IF NOT EXISTS positions_asmgcs_airport_idx ON positions (asmgcs_airport);
