import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { pool } from "../db.js";
import { consoleAuth } from "./divisions.js";

// TAS checks: whether each tracked flight is flying the TAS it filed (the plugin's TasMonitor, as
// the OzTAS plugin did). The tracking controller's plugin reports its flights every 15 seconds;
// the website's /console (TAS) reads them, the ones out by more than FLAG_SECONDS first.

// Out by more than this, early or late, a flight is flagged to be looked into.
export const FLAG_SECONDS = 120;
// A report this old is from a plugin that has stopped: its flights are not shown.
const FRESH_SECONDS = 90;

const time = z.string().datetime({ offset: true });
const reportSchema = z.object({
  flights: z.array(z.object({
    callsign: z.string().trim().min(2).max(20).transform(value => value.toUpperCase()),
    waypoint: z.string().max(32).nullish(),
    eto: time.nullish(),
    // When the leg began and the TAS it is timed at, for the recommended TAS.
    leg_start: time.nullish(),
    leg_tas: z.number().int().positive().nullish(),
    projected: time.nullish(),
    projected_delta_seconds: z.number().int().nullish(),
    last: z.object({
      waypoint: z.string().max(32),
      eto: time,
      ato: time,
      delta_seconds: z.number().int(),
      start: time.nullish(),
      tas: z.number().int().positive().nullish()
    }).nullish(),
    status: z.enum(["monitoring", "waiting", "level", "vectored", "off_route"]),
    leg_spoiled: z.string().max(32).nullish(),
    altitude: z.number().int().nullish(),
    rfl: z.number().int().nullish(),
    tas: z.number().int().nullish(),
    ground_speed: z.number().int().nullish()
  })).max(500)
});

type Check = z.infer<typeof reportSchema>["flights"][number];

// One timing of a leg: vatSys's estimate against when the aircraft got there (or will, at its
// groundspeed), with when the leg began and the TAS it was flown at, where the plugin sent them.
type Timing = { delta: number; start?: string | null; eto?: string | null; actual?: string | null; tas?: number | null };

function timings(check: Check): Timing[] {
  const found: Timing[] = [];
  if (check.last) found.push({ delta: check.last.delta_seconds, start: check.last.start, eto: check.last.eto, actual: check.last.ato, tas: check.last.tas });
  if (check.status === "monitoring" && typeof check.projected_delta_seconds === "number")
    found.push({ delta: check.projected_delta_seconds, start: check.leg_start, eto: check.eto, actual: check.projected, tas: check.leg_tas });
  return found;
}

// How far out the flight is: the last waypoint it passed on a leg that counted, or where it is
// heading now while its leg still counts - whichever is further.
function worstTiming(check: Check): Timing | null {
  return timings(check).reduce<Timing | null>((a, b) => !a || Math.abs(b.delta) > Math.abs(a.delta) ? b : a, null);
}

export function worstDelta(check: Check): number | null {
  return worstTiming(check)?.delta ?? null;
}

// Legs shorter than this, planned or flown, say too little about the TAS to recommend one.
const MIN_LEG_SECONDS = 120;

// The TAS that would have had vatSys's estimate right for the leg the flight is furthest out on:
// the filed TAS scaled by how long the leg was planned to take against how long it took (or is
// taking), to the nearest 10 kt. Null when the leg's start or TAS was not sent, or the leg is short.
export function recommendedTas(check: Check): number | null {
  const timing = worstTiming(check);
  if (!timing?.start || !timing.tas || !timing.eto || !timing.actual) return null;
  const start = Date.parse(timing.start);
  const planned = (Date.parse(timing.eto) - start) / 1000;
  const flown = (Date.parse(timing.actual) - start) / 1000;
  if (!(planned >= MIN_LEG_SECONDS && flown >= MIN_LEG_SECONDS)) return null;
  return Math.round(timing.tas * planned / flown / 10) * 10;
}

// The leg a plugin picks up part way along - after a reconnect, a vatSys restart or a handoff - is
// carried over from whoever reported the flight before: a plugin only has vatSys's TAS-based
// estimate for a waypoint if it saw the previous one passed. ML-ELW_CTR restarted vatSys between
// DOSEL and ARRAN (14 Dec 2026), and VOZ867's ARRAN went untimed.
type CarriedLeg = {
  callsign: string; waypoint: string; eto: string; leg_start: string | null; leg_tas: number | null;
  leg_spoiled: string | null; last: Check["last"] | null;
};

function carryOver(flight: Check, before: Check | undefined): CarriedLeg | null {
  if (!before) return null;
  // The last result stands until a newer one replaces it.
  if (!flight.last && before.last) flight.last = before.last;
  if (flight.eto || !flight.waypoint || !before.eto || before.waypoint !== flight.waypoint) return null;

  flight.eto = before.eto;
  flight.leg_start = before.leg_start ?? null;
  flight.leg_tas = before.leg_tas ?? flight.leg_tas ?? null;
  flight.leg_spoiled = flight.leg_spoiled ?? before.leg_spoiled ?? null;
  if (flight.status === "waiting") flight.status = (flight.leg_spoiled as Check["status"] | null) ?? "monitoring";
  return {
    callsign: flight.callsign, waypoint: flight.waypoint, eto: before.eto, leg_start: flight.leg_start ?? null,
    leg_tas: flight.leg_tas ?? null, leg_spoiled: before.leg_spoiled ?? null, last: flight.last ?? null
  };
}

export async function tasRoutes(app: FastifyInstance): Promise<void> {
  app.post("/tas", async (request, reply) => {
    const parsed = reportSchema.safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(422).send({ message: "Invalid TAS report.", errors: parsed.error.flatten() });
    const { server, cid, callsign } = request.controller;
    const flights = [...new Map(parsed.data.flights.map(flight => [flight.callsign, flight])).values()];

    const legs: CarriedLeg[] = [];
    if (flights.length > 0) {
      const before = new Map((await pool.query<{ callsign: string; data: Check }>(
        "SELECT callsign, data FROM tas_checks WHERE server=$1 AND callsign = ANY($2::text[])",
        [server, flights.map(flight => flight.callsign)])).rows.map(row => [row.callsign, row.data]));
      for (const flight of flights) {
        const carried = carryOver(flight, before.get(flight.callsign));
        if (carried) legs.push(carried);
      }
    }

    // What this controller no longer tracks is no longer theirs to report. Released, not deleted:
    // whoever reports it next takes its leg over (see carryOver).
    await pool.query(
      `UPDATE tas_checks SET released_at=now() WHERE server=$1 AND reported_by_cid=$2 AND reported_by_callsign=$3
         AND released_at IS NULL AND NOT (callsign = ANY($4::text[]))`,
      [server, cid, callsign, flights.map(flight => flight.callsign)]);
    if (flights.length > 0) {
      await pool.query(
        `INSERT INTO tas_checks (server,callsign,reported_by_cid,reported_by_callsign,data,updated_at,released_at)
         SELECT $1, f->>'callsign', $2, $3, f, now(), NULL FROM jsonb_array_elements($4::jsonb) AS f
         ON CONFLICT (server,callsign) DO UPDATE SET reported_by_cid=excluded.reported_by_cid,
           reported_by_callsign=excluded.reported_by_callsign, data=excluded.data, updated_at=now(), released_at=NULL`,
        [server, cid, callsign, JSON.stringify(flights)]);
    }
    // The legs carried over, for the plugin to time from here on.
    return { legs };
  });
}

const serverSchema = z.enum(["all", "live", "sb1", "sb2"]).default("all");

export async function adminTasRoutes(app: FastifyInstance): Promise<void> {
  await app.register(async admin => {
    admin.addHook("preHandler", consoleAuth);

    // Every flight being checked, the ones out by more than FLAG_SECONDS first and furthest out
    // first among them; then the rest by callsign.
    admin.get<{ Querystring: { server?: string } }>("/admin/tas", async (request, reply) => {
      const server = serverSchema.safeParse(request.query.server);
      if (!server.success) return reply.code(400).send({ message: "server must be all, live, sb1 or sb2." });
      const rows = (await pool.query<{ server: string; callsign: string; reported_by_callsign: string; data: Check; updated_at: Date }>(
        `SELECT server, callsign, reported_by_callsign, data, updated_at FROM tas_checks
          WHERE released_at IS NULL AND updated_at >= now() - make_interval(secs => $1) AND ($2 = 'all' OR server = $2)`,
        [FRESH_SECONDS, server.data])).rows;

      const flights = rows.map(row => {
        const delta = worstDelta(row.data);
        return {
          ...row.data, server: row.server, callsign: row.callsign, tracked_by: row.reported_by_callsign, updated_at: row.updated_at,
          delta_seconds: delta, flagged: delta !== null && Math.abs(delta) > FLAG_SECONDS,
          recommended_tas: recommendedTas(row.data)
        };
      }).sort((a, b) => Number(b.flagged) - Number(a.flagged)
        || (a.flagged ? Math.abs(b.delta_seconds ?? 0) - Math.abs(a.delta_seconds ?? 0) : 0)
        || a.callsign.localeCompare(b.callsign));
      return { flag_seconds: FLAG_SECONDS, flights };
    });
  });
}
