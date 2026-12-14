import type { FastifyInstance } from "fastify";
import { pool } from "../db.js";
import { AIRCRAFT_COLUMNS, eventSlugs, WINDOW_FROM, WINDOW_TO, windowParameters } from "../records.js";
import { eventRegions } from "../regions.js";

// The website's /records: the division's events and the frames recorded over each (records.ts).
// Public, like /map.

// The longest stretch one request may read.
const MAX_SPAN_SECONDS = 30 * 60;

// What the event review has no use for, or that should not stay public for years, left out of
// everything served: a live map forgets, a recording does not. All of it is still in the database.
const WITHHELD = new Set([
  "remarks", "aircraft_equip", "aircraft_surv_equip", "aircraft_count", "text_only", "receive_only", "tas",
  "requests", "real_name", "cid", "controlling_cid", "requesting_cid", "target_cid", "updated_by_cid"
]);

export function publicRecord(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(publicRecord);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => !WITHHELD.has(key)).map(([key, inner]) => [key, publicRecord(inner)]));
}

const EVENT_SELECT = `
  SELECT id,name,link,banner,short_description,start_time,end_time,airports,organisers,
         ${WINDOW_FROM} AS window_from, ${WINDOW_TO} AS window_to
    FROM record_events`;

function status(event: { window_from: Date; window_to: Date }, frames: number): "upcoming" | "recording" | "recorded" | "missing" {
  const now = Date.now();
  if (event.window_from.getTime() > now) return "upcoming";
  if (event.window_to.getTime() >= now) return "recording";
  return frames > 0 ? "recorded" : "missing";
}

// The event a request names, by its slug or its VATSIM id, with its slug. One that is neither - an
// id is an integer column - is an event that does not exist.
export async function findEvent(value: string) {
  const byId = /^[0-9]{1,9}$/.test(value);
  if (!byId && !/^[0-9]{2}[a-z]{3}[0-9]{2}-[a-z0-9-]{1,140}$/.test(value)) return undefined;
  // Every event, since a slug depends on the others of its name that day. There are a few hundred a
  // year at most.
  const all = (await pool.query("SELECT id,name,start_time FROM record_events")).rows;
  const slugs = eventSlugs(all);
  const id = byId ? Number(value) : [...slugs].find(([, slug]) => slug === value)?.[0];
  if (id === undefined) return undefined;
  const event = (await pool.query(`${EVENT_SELECT} WHERE id=$3`, [...windowParameters(), id])).rows[0];
  return event && { ...event, slug: slugs.get(id), regions: eventRegions(event.organisers) };
}

export async function recordRoutes(app: FastifyInstance): Promise<void> {
  app.get("/records", async (_request, reply) => {
    reply.header("Cache-Control", "public, max-age=30");
    const rows = (await pool.query(
      `SELECT e.*, f.frame_count, f.first_frame_at, f.last_frame_at
         FROM (${EVENT_SELECT} ORDER BY start_time DESC LIMIT 500) e
         LEFT JOIN LATERAL (SELECT count(*)::int AS frame_count, min(at) AS first_frame_at, max(at) AS last_frame_at
                              FROM record_frames WHERE at BETWEEN e.window_from AND e.window_to) f ON true
        ORDER BY e.start_time DESC`, windowParameters())).rows;
    const slugs = eventSlugs((await pool.query("SELECT id,name,start_time FROM record_events")).rows);
    // regions: those of the divisions that organised it (regions.ts), for the list's filter.
    return rows.map(row => ({ ...row, slug: slugs.get(row.id), regions: eventRegions(row.organisers), status: status(row, row.frame_count) }));
  });

  // frames: the time of each, in epoch seconds, oldest first.
  app.get<{ Params: { id: string } }>("/records/:id", async (request, reply) => {
    const event = await findEvent(request.params.id);
    if (!event) return reply.code(404).send({ message: "No such event." });
    const frames = (await pool.query(
      "SELECT extract(epoch FROM at)::bigint AS at FROM record_frames WHERE at BETWEEN $1 AND $2 ORDER BY at",
      [event.window_from, event.window_to])).rows.map(row => Number(row.at));
    reply.header("Cache-Control", "public, max-age=10");
    return { ...event, status: status(event, frames.length), frames };
  });

  // The frames from `from` up to but not including `to`, with every blob they name. Kept to the
  // event's own window. Sectors, controllers and flights only: the ATIS and Arrival Lists recorded
  // are not served.
  app.get<{ Params: { id: string }; Querystring: { from?: string; to?: string } }>("/records/:id/frames", async (request, reply) => {
    const from = Number(request.query.from), to = Number(request.query.to);
    if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to > 1e10 || to <= from || to - from > MAX_SPAN_SECONDS) {
      return reply.code(422).send({ message: `from and to must be epoch seconds at most ${MAX_SPAN_SECONDS} apart.` });
    }
    const event = await findEvent(request.params.id);
    if (!event) return reply.code(404).send({ message: "No such event." });
    const frames = (await pool.query(
      `SELECT extract(epoch FROM at)::bigint AS at,ops,controllers,aircraft FROM record_frames
        WHERE at >= to_timestamp($1) AND at < to_timestamp($2) AND at BETWEEN $3 AND $4 ORDER BY at`,
      [from, to, event.window_from, event.window_to])).rows.map(row => ({
      at: Number(row.at), ops: Number(row.ops), controllers: Number(row.controllers),
      aircraft: row.aircraft as unknown[][]
    }));
    const detail = AIRCRAFT_COLUMNS.indexOf("detail"), route = AIRCRAFT_COLUMNS.indexOf("route");
    const ids = new Set<number>();
    for (const frame of frames) {
      for (const part of [frame.ops, frame.controllers]) ids.add(part);
      for (const row of frame.aircraft) {
        if (row[detail] != null) ids.add(Number(row[detail]));
        if (row[route] != null) ids.add(Number(row[route]));
      }
    }
    const blobs = ids.size === 0 ? [] : (await pool.query(
      "SELECT id,data FROM record_blobs WHERE id=ANY($1::bigint[])", [[...ids]])).rows;
    // A stretch that is over cannot change.
    if (to * 1000 < Date.now() - 60_000) reply.header("Cache-Control", "public, max-age=3600");
    return { columns: AIRCRAFT_COLUMNS, frames, blobs: Object.fromEntries(blobs.map(row => [row.id, publicRecord(row.data)])) };
  });
}
