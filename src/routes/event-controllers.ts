import type { FastifyInstance } from "fastify";
import { pool } from "../db.js";
import { consoleAuth } from "./divisions.js";
import { sectorRegions } from "./map.js";
import { findEvent } from "./records.js";

// Every controller who was connected during an event, with each of their connections: for the
// website's event records (/records/{event}), where only those with the "view all event controllers"
// attribute see it. Names and CIDs together, so behind the console token, never public.
//
// Two sources, merged:
//   - the event's recording (records.ts): every frame, about one each 15 s, holds the controllers
//     then on the network by CID and callsign. A callsign seen in frame after frame is one
//     connection, from the first frame it is in to the last.
//   - controller_sessions (sessions.ts), every live connection on a dataset callsign or by a plugin
//     user since 8 Dec 2026, which knows when each began and ended to the feed's 15 s as well.
// Names are VATSIM's, from controller_names, for anyone connected since those were kept; anyone
// else is their CID. Each connection has the region (regions.ts) of its position, as the recording
// had it or else as the dataset's callsigns and their prefixes say, or null where neither knows.

// Missing from the recording for no longer than this, a callsign is still the same connection: a
// reconnect, or a frame or two the feed left them out of.
const GAP_SECONDS = 5 * 60;
// A connection seen this recently is still going.
const ONLINE_SECONDS = 60;

type Span = { callsign: string; region: string | null; from: Date; to: Date };

export async function adminEventControllerRoutes(app: FastifyInstance): Promise<void> {
  await app.register(async admin => {
    admin.addHook("preHandler", consoleAuth);

    // Each controller connected at any point in the event's recording window, earliest on first,
    // with their connections cut to that window.
    admin.get<{ Params: { id: string } }>("/admin/records/:id/controllers", async (request, reply) => {
      const event = await findEvent(request.params.id);
      if (!event) return reply.code(404).send({ message: "No such event." });
      const from: Date = event.window_from, to: Date = event.window_to;

      const [recorded, sessions] = await Promise.all([
        // Gaps and islands: a callsign's frames, numbered into runs wherever GAP_SECONDS pass
        // between two of them.
        pool.query<{ cid: number; callsign: string; region: string | null; from_at: Date; to_at: Date }>(
          `WITH seen AS (
             SELECT DISTINCT (c->>'cid')::int AS cid, c->>'callsign' AS callsign, c->>'region' AS region, f.at
               FROM record_frames f
               JOIN record_blobs b ON b.id = f.controllers
               CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(b.data) = 'array' THEN b.data ELSE '[]'::jsonb END) c
              WHERE f.at BETWEEN $1 AND $2 AND c->>'cid' ~ '^[0-9]{1,9}$' AND coalesce(c->>'callsign', '') <> ''),
           marked AS (
             SELECT cid, callsign, region, at,
                    CASE WHEN at - lag(at) OVER (PARTITION BY cid, callsign ORDER BY at) > make_interval(secs => $3) THEN 1 ELSE 0 END AS starts
               FROM seen),
           runs AS (
             SELECT cid, callsign, region, at, sum(starts) OVER (PARTITION BY cid, callsign ORDER BY at) AS run FROM marked)
           SELECT cid, callsign, max(region) AS region, min(at) AS from_at, max(at) AS to_at FROM runs GROUP BY cid, callsign, run`,
          [from, to, GAP_SECONDS]),
        pool.query<{ cid: number; callsign: string; region?: string | null; from_at: Date; to_at: Date }>(
          `SELECT cid, callsign, greatest(logon_at, $1) AS from_at, least(last_seen_at, $2) AS to_at
             FROM controller_sessions WHERE logon_at < $2 AND last_seen_at > $1`, [from, to])
      ]);
      const regions = await sectorRegions();
      const regionOf = (callsign: string) => {
        const upper = callsign.toUpperCase();
        return regions.callsigns[upper] ?? regions.prefixes[upper.split(/[-_]/)[0]!] ?? null;
      };

      // Per CID, every span from either source, then those of one callsign that overlap or nearly
      // meet made one.
      const spans = new Map<number, Span[]>();
      for (const row of [...recorded.rows, ...sessions.rows]) {
        const list = spans.get(row.cid) ?? [];
        spans.set(row.cid, list);
        list.push({ callsign: row.callsign, region: row.region || regionOf(row.callsign), from: row.from_at, to: row.to_at });
      }
      const names = spans.size === 0 ? new Map<number, string>() : new Map((await pool.query<{ cid: number; name: string }>(
        "SELECT cid, name FROM controller_names WHERE cid = ANY($1::int[])", [[...spans.keys()]])).rows.map(row => [row.cid, row.name]));

      const now = Date.now();
      const controllers = [...spans].map(([cid, list]) => {
        const connections = merge(list).map(span => ({
          callsign: span.callsign, region: span.region, from: span.from, to: span.to,
          online: span.to.getTime() >= now - ONLINE_SECONDS * 1000
        }));
        const minutes = connections.reduce((total, c) => total + Math.round((c.to.getTime() - c.from.getTime()) / 60_000), 0);
        return { cid, name: names.get(cid) ?? null, minutes, connections };
      }).sort((a, b) => start(a.connections) - start(b.connections) || a.cid - b.cid);

      return {
        event: { id: event.id, slug: event.slug, name: event.name, start_time: event.start_time, end_time: event.end_time, window_from: from, window_to: to },
        controllers
      };
    });
  });
}

const start = (connections: Array<{ from: Date }>) => connections[0]?.from.getTime() ?? 0;

// One callsign's spans that overlap, or have under GAP_SECONDS between them, as one; earliest first.
function merge(spans: Span[]): Span[] {
  const sorted = [...spans].sort((a, b) => a.callsign.localeCompare(b.callsign) || a.from.getTime() - b.from.getTime());
  const merged: Span[] = [];
  for (const span of sorted) {
    const last = merged.at(-1);
    if (last && last.callsign === span.callsign && span.from.getTime() - last.to.getTime() <= GAP_SECONDS * 1000) {
      if (span.to > last.to) last.to = span.to;
      last.region ??= span.region;
    } else {
      merged.push({ ...span });
    }
  }
  return merged.sort((a, b) => a.from.getTime() - b.from.getTime() || a.callsign.localeCompare(b.callsign));
}
