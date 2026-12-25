// Sector outlines as the maps are sent them, in far fewer bytes than the dataset's own.
//
// Only what is sent is reduced: the sectors table keeps the dataset's outlines, and /map/traffic's
// point-in-airspace test reads those.

import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { brotliCompress, constants } from "node:zlib";
import { pool } from "./db.js";

export type Point = { lat: number; lon: number };

// The dataset's outlines are worked out to as many as fifteen decimals, which no map can show and
// which barely compress. Four puts a corner within about 6 m of where it was - and the same corner
// in two neighbouring sectors is moved alike, so shared borders still meet.
const SCALE = 10_000;
const round = (value: number): number => Math.round(Number(value) * SCALE) / SCALE;

export function compactBoundary(boundary: unknown): Point[][] {
  if (!Array.isArray(boundary)) return [];
  return boundary.filter(Array.isArray).map((ring: Point[]) => {
    const out: Point[] = [];
    for (const point of ring) {
      const next = { lat: round(point.lat), lon: round(point.lon) };
      const last = out[out.length - 1];
      if (!last || last.lat !== next.lat || last.lon !== next.lon) out.push(next);
    }
    // Too small an outline to survive is left as it was, rather than lost from the map.
    return out.length < 3 ? ring : out;
  });
}

export type SectorShapes = {
  boundaries: Map<string, Point[][]>;
  json: Buffer;
  etag: string;
  // Null until it has been worked out, a few seconds after the shapes are first read.
  brotli: Buffer | null;
};

let cache: { version: string; shapes: SectorShapes } | null = null;

// Every sector's shape, rebuilt only when the dataset sync has written to the table. The sync is a
// process of its own, so the table is what says so.
export async function sectorShapes(onError: (error: unknown) => void): Promise<SectorShapes> {
  const version = String((await pool.query("SELECT count(*) || '|' || coalesce(max(updated_at)::text,'') AS version FROM sectors")).rows[0].version);
  if (cache?.version === version) return cache.shapes;

  const rows = (await pool.query(
    "SELECT name,full_name,type,callsign,frequency,responsible_sectors,boundary,region FROM sectors ORDER BY name")).rows
    .map(row => ({ ...row, boundary: compactBoundary(row.boundary) }));
  const json = Buffer.from(JSON.stringify(rows));
  const etag = createHash("sha256").update(json).digest("hex").slice(0, 32);
  // The daily sync touches every row, usually without changing any.
  if (cache?.shapes.etag === etag) {
    cache.version = version;
    return cache.shapes;
  }

  const shapes: SectorShapes = { boundaries: new Map(rows.map(row => [row.name, row.boundary])), json, etag, brotli: null };
  cache = { version, shapes };
  // Slow (seconds), but off the event loop and once per change. Until it is ready the plain answer
  // is sent, which Caddy compresses less tightly on its way out. 10 rather than 11, which takes
  // three times as long to save another 5%.
  promisify(brotliCompress)(json, { params: {
    [constants.BROTLI_PARAM_QUALITY]: 10, [constants.BROTLI_PARAM_SIZE_HINT]: json.length
  } }).then(brotli => { shapes.brotli = brotli; }, onError);
  return shapes;
}

export function acceptsBrotli(header: string | string[] | undefined): boolean {
  return String(header ?? "").toLowerCase().split(",").some(part => {
    const [name, ...params] = part.split(";").map(piece => piece.trim());
    return name === "br" && !params.some(param => /^q=0(\.0*)?$/.test(param));
  });
}
