import { createHash } from "node:crypto";
import type { FastifyBaseLogger } from "fastify";
import { z } from "zod";
import { reportServerError } from "./alerts.js";
import { config } from "./config.js";
import { pool } from "./db.js";
import { aircraftSnapshot, atisSnapshot, controllersSnapshot, opsSnapshot, routesSnapshot } from "./routes/map.js";

// Event recordings: the live network as the /live-map showed it, saved during each of the
// division's events so the website's /records can play it back (routes/records.ts serves them).
//
// The events are VATSIM's own list (my.vatsim.net), read every EVENTS_SYNC_MINUTES into
// record_events. While any event's window is open - RECORD_LEAD_MINUTES before it starts to
// RECORD_TRAIL_MINUTES after it ends - a frame of the live network is written every
// RECORD_INTERVAL_SECONDS (migrations/019_event_records.sql). Live only: events run there, and
// SweatBox traffic is training nobody asked to keep.
//
// Everything OzServer holds is kept: sectors, requests, controllers, flight records in full, ATIS
// and Arrival Lists. What the public page is given of it is decided when it is served, not here.
//
// A frame keeps per flight only what changes all the time (AIRCRAFT_COLUMNS). The rest - the
// flight's details, its route's geometry, and the other pictures - is stored once in record_blobs
// each time it changes, and the frame names it by id.

const EVENTS_URL = (division: string) => `https://my.vatsim.net/api/v2/events/view/division/${encodeURIComponent(division)}`;

// my.vatsim.net's event object, as much of it as is kept. Anything it does not say is left empty
// rather than failing the whole list.
const vatsimEventSchema = z.object({
  id: z.number().int().positive(),
  type: z.string().nullish(),
  name: z.string().min(1),
  link: z.string().nullish(),
  banner: z.string().nullish(),
  short_description: z.string().nullish(),
  start_time: z.string(),
  end_time: z.string(),
  airports: z.array(z.object({ icao: z.string() }).passthrough()).nullish(),
  organisers: z.array(z.object({
    region: z.string().nullish(), division: z.string().nullish(), subdivision: z.string().nullish(),
    organised_by_vatsim: z.boolean().nullish()
  }).passthrough()).nullish()
}).passthrough();

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

// What the website's address calls an event: the UTC date it starts and its name, as in
// 30nov26-spilled-milk-run-monday.
export function eventSlug(event: { name: string; start_time: Date }): string {
  const date = event.start_time;
  const day = String(date.getUTCDate()).padStart(2, "0") + MONTHS[date.getUTCMonth()] + String(date.getUTCFullYear()).slice(-2);
  // Accents and apostrophes go without leaving a gap; anything else that is not a letter or digit is one.
  const name = event.name.normalize("NFKD").replace(/[\u0300-\u036f'\u2019]/g, "").toLowerCase()
    .replace(/[^a-z0-9]+/g, "-").slice(0, 120).replace(/^-+|-+$/g, "");
  return `${day}-${name || "event"}`;
}

// Each event's slug, by id. Two of the same name on the same day are told apart by a number: the
// lowest id has the plain one, so it keeps its address when the other is added.
export function eventSlugs(events: Array<{ id: number; name: string; start_time: Date }>): Map<number, string> {
  const slugs = new Map<number, string>();
  const used = new Set<string>();
  for (const event of [...events].sort((a, b) => a.id - b.id)) {
    const base = eventSlug(event);
    let slug = base;
    for (let n = 2; used.has(slug); n++) slug = `${base}-${n}`;
    used.add(slug);
    slugs.set(event.id, slug);
  }
  return slugs;
}

// Links and banners are put on the website's page as they are, so only web addresses are kept.
const webUrl = (value: string | null | undefined) => value && /^https?:\/\//i.test(value) ? value : null;

export type RecordEvent = {
  id: number; name: string; link: string | null; banner: string | null; short_description: string | null;
  start_time: Date; end_time: Date; airports: string[];
  organisers: Array<{ region: string | null; division: string | null; subdivision: string | null }>;
};

// The division's events in VATSIM's answer: those it organises (alone or with another division),
// excluding controller examinations, which are listed alongside events but are not ones. An entry
// that does not parse, or whose times do not, is skipped on its own.
export function parseVatsimEvents(body: unknown, division: string): RecordEvent[] {
  const list = (body as { data?: unknown })?.data;
  if (!Array.isArray(list)) return [];
  const events: RecordEvent[] = [];
  for (const item of list) {
    const parsed = vatsimEventSchema.safeParse(item);
    if (!parsed.success) continue;
    const event = parsed.data;
    if (/examination/i.test(event.type ?? "")) continue;
    const organisers = (event.organisers ?? []).map(o => ({
      region: o.region ?? null, division: o.division ?? null, subdivision: o.subdivision ?? null
    }));
    if (!organisers.some(o => o.division?.toUpperCase() === division.toUpperCase())) continue;
    const start = new Date(event.start_time), end = new Date(event.end_time);
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end <= start) continue;
    events.push({
      id: event.id, name: event.name.trim(), link: webUrl(event.link), banner: webUrl(event.banner),
      short_description: event.short_description ?? null, start_time: start, end_time: end,
      airports: [...new Set((event.airports ?? []).map(a => a.icao.trim().toUpperCase()).filter(Boolean))],
      organisers
    });
  }
  return events;
}

// The stretch of time recorded for an event, as SQL over record_events. $1 and $2 are the lead and
// trail in minutes. No event is recorded past MAX_EVENT_HOURS, so one listed for weeks (a tour)
// does not have the network recorded day and night.
const MAX_EVENT_HOURS = 24;
export const WINDOW_FROM = "(start_time - ($1*interval '1 minute'))";
export const WINDOW_TO = `(LEAST(end_time, start_time + interval '${MAX_EVENT_HOURS} hours') + ($2*interval '1 minute'))`;
export const windowParameters = () => [config.RECORD_LEAD_MINUTES, config.RECORD_TRAIL_MINUTES];

// ---------------------------------------------------------------------------------------------
// Frames

// What a frame keeps for each flight, in this order: what moves, or is different on every push, and
// so would make the flight's details new in every frame. Then the ids of its details and its route.
const MOVING_FIELDS = [
  "lat", "lon", "altitude", "ground_speed", "heading", "vertical_rate", "on_ground", "eta", "last_seen_at", "datafeed_position_at"
] as const;
export const AIRCRAFT_COLUMNS = ["callsign", ...MOVING_FIELDS, "detail", "route"] as const;

// A route without its times. Its times (passed, estimates, holds) are in the details' route_times, so
// a flight passing a waypoint does not store its whole route again.
const ROUTE_TIME_FIELDS = ["ato", "est", "hold"] as const;

export type Blob = { hash: string; data: unknown };

export function blobOf(data: unknown): Blob {
  return { hash: createHash("sha1").update(JSON.stringify(data)).digest("hex"), data };
}

function without(source: Record<string, unknown>, fields: readonly string[]) {
  return Object.fromEntries(Object.entries(source).filter(([key]) => !fields.includes(key)));
}

// One frame's flights: a row per flight (AIRCRAFT_COLUMNS, with its details and route as blob
// hashes until they are stored), and the blobs those name.
export function compactAircraft(
  aircraft: Array<Record<string, unknown>>,
  routes: Array<{ callsign: string; route_points: unknown; route_next_index: number | null }>
): { rows: unknown[][]; blobs: Blob[] } {
  const routeBy = new Map(routes.map(route => [route.callsign, route]));
  const blobs = new Map<string, Blob>();
  const keep = (data: unknown) => {
    const blob = blobOf(data);
    blobs.set(blob.hash, blob);
    return blob.hash;
  };
  const rows = aircraft.map(flight => {
    const callsign = String(flight.callsign);
    const route = routeBy.get(callsign);
    const points = Array.isArray(route?.route_points)
      ? (route.route_points as unknown[]).filter((p): p is Record<string, unknown> => !!p && typeof p === "object")
        .map(p => without(p, ROUTE_TIME_FIELDS))
      : null;
    const detail = without({ ...flight, route_next_index: route?.route_next_index ?? null }, MOVING_FIELDS);
    return [
      callsign, ...MOVING_FIELDS.map(field => flight[field] ?? null),
      keep(detail), points && points.length > 1 ? keep(points) : null
    ];
  });
  return { rows, blobs: [...blobs.values()] };
}

// The sector picture without what changes on every read - when it was generated, and when each
// controller's client last called - so it is stored again only when something in it does change.
// Whether each controller was answering at the time stays (online).
export function normaliseOps(ops: Awaited<ReturnType<typeof opsSnapshot>>) {
  const { generated_at: _generated, presence_timeout_seconds: _timeout, ...rest } = ops;
  return {
    ...rest,
    ownerships: ops.ownerships.map(({ last_seen_at: _seen, ...ownership }) => ownership),
    controllers: ops.controllers.map(({ last_seen_at: _seen, ...controller }) => controller)
  };
}

// Blob ids already in the table, by hash, so an unchanged flight's details are not looked up on
// every frame. Cleared when it grows large; it is only a shortcut.
const knownBlobs = new Map<string, number>();

async function storeBlobs(blobs: Blob[]): Promise<Map<string, number>> {
  const ids = new Map<string, number>();
  const unknown = blobs.filter(blob => {
    const id = knownBlobs.get(blob.hash);
    if (id !== undefined) ids.set(blob.hash, id);
    return id === undefined;
  });
  if (unknown.length) {
    // Inserted where new, then every id read back in one query: ON CONFLICT DO NOTHING returns no
    // row for one already there.
    await pool.query(
      `INSERT INTO record_blobs (hash,data)
       SELECT b.hash, b.data FROM jsonb_to_recordset($1::jsonb) AS b(hash text, data jsonb)
       ON CONFLICT (hash) DO NOTHING`,
      [JSON.stringify(unknown)]);
    const rows = (await pool.query<{ id: string; hash: string }>(
      "SELECT id,hash FROM record_blobs WHERE hash=ANY($1)", [unknown.map(blob => blob.hash)])).rows;
    if (knownBlobs.size > 50_000) knownBlobs.clear();
    for (const row of rows) {
      ids.set(row.hash, Number(row.id));
      knownBlobs.set(row.hash, Number(row.id));
    }
  }
  return ids;
}

// The order each Arrival List was in, and who had it open.
async function arrivalsSnapshot() {
  const [sequences, viewers] = await Promise.all([
    pool.query(`SELECT ades,callsign,seq_index,updated_by_callsign FROM arrival_sequences
                 WHERE server='live' ORDER BY ades,seq_index,callsign`),
    pool.query(`SELECT DISTINCT ades,controller_callsign FROM arrival_list_viewers
                 WHERE server='live' AND last_seen_at >= now()-interval '30 seconds' ORDER BY ades,controller_callsign`)
  ]);
  return { sequences: sequences.rows, viewers: viewers.rows };
}

// Writes one frame of the live network, at the current second.
export async function recordFrame(): Promise<void> {
  const [ops, controllers, aircraft, routes, atis, arrivals] = await Promise.all([
    opsSnapshot("live"), controllersSnapshot("live"), aircraftSnapshot("live"), routesSnapshot("live"),
    atisSnapshot("live"), arrivalsSnapshot()
  ]);
  const { rows, blobs } = compactAircraft(aircraft as Array<Record<string, unknown>>, routes);
  // A blob each, so one of them changing does not store the others again.
  const parts = [normaliseOps(ops), controllers, atis, arrivals].map(blobOf);
  const ids = await storeBlobs([...parts, ...blobs]);
  const id = (hash: unknown) => hash === null ? null : ids.get(hash as string)!;
  const detail = AIRCRAFT_COLUMNS.indexOf("detail"), route = AIRCRAFT_COLUMNS.indexOf("route");
  for (const row of rows) {
    row[detail] = id(row[detail]);
    row[route] = id(row[route]);
  }
  await pool.query(
    `INSERT INTO record_frames (at,ops,controllers,atis,arrivals,aircraft)
     VALUES (date_trunc('second',now()),$1,$2,$3,$4,$5) ON CONFLICT (at) DO NOTHING`,
    [...parts.map(part => id(part.hash)), JSON.stringify(rows)]);
}

// ---------------------------------------------------------------------------------------------
// Events

// Reads the division's events from VATSIM and brings record_events up to date with them. An event
// not yet begun that VATSIM no longer lists has been cancelled and goes; one that has begun stays,
// whatever VATSIM says, since it may have been recorded. A failed fetch changes nothing.
// Each division in EVENTS_DIVISIONS is read in turn; the count is of all their events, or null if
// any could not be read (those that were are still brought up to date).
export async function syncEvents(): Promise<number | null> {
  let total: number | null = 0;
  for (const division of config.EVENTS_DIVISIONS) {
    const count = await syncDivision(division);
    total = count === null || total === null ? null : total + count;
  }
  return total;
}

async function syncDivision(division: string): Promise<number | null> {
  let body: unknown;
  try {
    const response = await fetch(EVENTS_URL(division), {
      headers: { Accept: "application/json" }, signal: AbortSignal.timeout(15_000)
    });
    if (!response.ok) return null;
    body = await response.json();
  } catch {
    return null;
  }
  const events = parseVatsimEvents(body, division);
  for (const event of events) {
    await pool.query(
      `INSERT INTO record_events (id,name,link,banner,short_description,start_time,end_time,airports,organisers,listed_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,now())
       ON CONFLICT (id) DO UPDATE SET name=EXCLUDED.name, link=EXCLUDED.link, banner=EXCLUDED.banner,
         short_description=EXCLUDED.short_description, start_time=EXCLUDED.start_time, end_time=EXCLUDED.end_time,
         airports=EXCLUDED.airports, organisers=EXCLUDED.organisers, listed_at=now()`,
      [event.id, event.name, event.link, event.banner, event.short_description, event.start_time, event.end_time,
        event.airports, JSON.stringify(event.organisers)]);
  }
  // Not on an answer with no events in it at all, which is as likely to be a fault as every
  // upcoming event having been cancelled. Only this division's: another's are on its own list.
  if (events.length) {
    await pool.query(
      `DELETE FROM record_events WHERE start_time > now() AND NOT (id = ANY($1))
         AND (EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(organisers)='array' THEN organisers ELSE '[]'::jsonb END) o
                      WHERE upper(o->>'division') = $2)
              OR organisers = '[]'::jsonb)`,
      [events.map(e => e.id), division.toUpperCase()]);
  }
  return events.length;
}

// Whether any event's recording window is open now.
async function windowOpen(): Promise<boolean> {
  const row = (await pool.query(
    `SELECT 1 FROM record_events
      WHERE ${WINDOW_FROM} <= now() AND ${WINDOW_TO} >= now() LIMIT 1`, windowParameters())).rows[0];
  return !!row;
}

// Starts the event sync and the recorder. Returns a stop function. Does nothing with RECORD_EVENTS
// off.
export function startRecorder(log: FastifyBaseLogger): () => void {
  if (!config.RECORD_EVENTS) return () => {};
  let open = false;
  let recording = false;

  const sync = async () => {
    try {
      const count = await syncEvents();
      if (count === null) log.warn("Could not read VATSIM's event list.");
      open = await windowOpen();
    } catch (error) {
      log.error(error);
      reportServerError("event sync", error);
    }
  };
  // Whether a window is open is read again every minute, so an event's start is noticed within a
  // minute of its window opening even between syncs.
  const checkWindow = async () => {
    try { open = await windowOpen(); } catch (error) { log.warn(error, "Could not check event windows."); }
  };
  const tick = async () => {
    if (!open || recording) return;
    recording = true;
    try {
      await recordFrame();
    } catch (error) {
      log.error(error);
      reportServerError("event recording", error);
    } finally {
      recording = false;
    }
  };

  void sync();
  const timers = [
    setInterval(() => void sync(), config.EVENTS_SYNC_MINUTES * 60_000),
    setInterval(() => void checkWindow(), 60_000),
    setInterval(() => void tick(), config.RECORD_INTERVAL_SECONDS * 1000)
  ];
  for (const timer of timers) timer.unref();
  return () => { for (const timer of timers) clearInterval(timer); };
}
