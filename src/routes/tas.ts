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
    projected: time.nullish(),
    projected_delta_seconds: z.number().int().nullish(),
    last: z.object({
      waypoint: z.string().max(32),
      eto: time,
      ato: time,
      delta_seconds: z.number().int()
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

// How far out the flight is: the last waypoint it passed on a leg that counted, or where it is
// heading now while its leg still counts - whichever is further.
export function worstDelta(check: Check): number | null {
  const deltas = [check.last?.delta_seconds,
    check.status === "monitoring" ? check.projected_delta_seconds : null].filter((d): d is number => typeof d === "number");
  return deltas.length ? deltas.reduce((a, b) => Math.abs(b) > Math.abs(a) ? b : a) : null;
}

export async function tasRoutes(app: FastifyInstance): Promise<void> {
  app.post("/tas", async (request, reply) => {
    const parsed = reportSchema.safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(422).send({ message: "Invalid TAS report.", errors: parsed.error.flatten() });
    const { server, cid, callsign } = request.controller;
    const flights = [...new Map(parsed.data.flights.map(flight => [flight.callsign, flight])).values()];

    // What this controller no longer tracks is no longer theirs to report.
    await pool.query(
      `DELETE FROM tas_checks WHERE server=$1 AND reported_by_cid=$2 AND reported_by_callsign=$3 AND NOT (callsign = ANY($4::text[]))`,
      [server, cid, callsign, flights.map(flight => flight.callsign)]);
    if (flights.length > 0) {
      await pool.query(
        `INSERT INTO tas_checks (server,callsign,reported_by_cid,reported_by_callsign,data,updated_at)
         SELECT $1, f->>'callsign', $2, $3, f, now() FROM jsonb_array_elements($4::jsonb) AS f
         ON CONFLICT (server,callsign) DO UPDATE SET reported_by_cid=excluded.reported_by_cid,
           reported_by_callsign=excluded.reported_by_callsign, data=excluded.data, updated_at=now()`,
        [server, cid, callsign, JSON.stringify(flights)]);
    }
    return reply.code(204).send();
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
          WHERE updated_at >= now() - make_interval(secs => $1) AND ($2 = 'all' OR server = $2)`,
        [FRESH_SECONDS, server.data])).rows;

      const flights = rows.map(row => {
        const delta = worstDelta(row.data);
        return {
          ...row.data, server: row.server, callsign: row.callsign, tracked_by: row.reported_by_callsign, updated_at: row.updated_at,
          delta_seconds: delta, flagged: delta !== null && Math.abs(delta) > FLAG_SECONDS
        };
      }).sort((a, b) => Number(b.flagged) - Number(a.flagged)
        || (a.flagged ? Math.abs(b.delta_seconds ?? 0) - Math.abs(a.delta_seconds ?? 0) : 0)
        || a.callsign.localeCompare(b.callsign));
      return { flag_seconds: FLAG_SECONDS, flights };
    });
  });
}
