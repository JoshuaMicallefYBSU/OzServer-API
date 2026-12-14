import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { pool } from "../db.js";
import { consoleAuth } from "./divisions.js";

// Every controller who was connected during a stretch of time - an event, say - with each of their
// connections in it: for the website's /console (All controllers), which only those with the
// "view all event controllers" attribute may open. Read from controller_sessions (sessions.ts),
// which holds every live connection on a dataset callsign or by a plugin user since 8 Dec 2026.

// A connection seen this recently is still going.
const ONLINE_SECONDS = 60;
// The longest stretch asked for at once.
const MAX_RANGE_HOURS = 7 * 24;
// Events offered to pick from: those that started within this many days.
const EVENT_DAYS = 30;

const time = z.string().datetime({ offset: true });
const querySchema = z.object({ from: time, to: time }).refine(
  q => Date.parse(q.to) > Date.parse(q.from), { message: "to must be after from." }).refine(
  q => Date.parse(q.to) - Date.parse(q.from) <= MAX_RANGE_HOURS * 3_600_000, { message: `At most ${MAX_RANGE_HOURS / 24} days at once.` });

type Row = {
  cid: number; name: string | null; callsign: string; division: string | null; rating: number | null;
  logon_at: Date; last_seen_at: Date; plugin: boolean; online: boolean;
};

export async function adminEventControllerRoutes(app: FastifyInstance): Promise<void> {
  await app.register(async admin => {
    admin.addHook("preHandler", consoleAuth);

    // Recent events, for the console to offer their times.
    admin.get("/admin/event-controllers/events", async () => {
      const events = (await pool.query<{ id: number; name: string; start_time: Date; end_time: Date }>(
        `SELECT id, name, start_time, end_time FROM record_events
          WHERE start_time >= now() - make_interval(days => $1) AND start_time <= now() + interval '1 day'
          ORDER BY start_time DESC`, [EVENT_DAYS])).rows;
      return { events };
    });

    // Each controller connected at any point between from and to, earliest on first, with every
    // connection of theirs that overlaps it - in full, not cut to the range.
    admin.get<{ Querystring: { from?: string; to?: string } }>("/admin/event-controllers", async (request, reply) => {
      const query = querySchema.safeParse(request.query);
      if (!query.success) return reply.code(400).send({ message: query.error.issues[0]?.message ?? "from and to must be times." });
      const { from, to } = query.data;

      const rows = (await pool.query<Row>(
        `SELECT s.cid, n.name, s.callsign, s.division, s.rating, s.logon_at, s.last_seen_at, s.plugin,
                s.last_seen_at >= now() - make_interval(secs => $3) AS online
           FROM controller_sessions s LEFT JOIN controller_names n ON n.cid = s.cid
          WHERE s.logon_at < $2::timestamptz AND s.last_seen_at > $1::timestamptz
          ORDER BY s.logon_at, s.callsign`, [from, to, ONLINE_SECONDS])).rows;

      const controllers = new Map<number, {
        cid: number; name: string | null; division: string | null; rating: number | null; minutes: number;
        connections: Array<{ callsign: string; logon_at: Date; last_seen_at: Date; online: boolean; plugin: boolean }>;
      }>();
      for (const row of rows) {
        const controller = controllers.get(row.cid) ?? { cid: row.cid, name: row.name, division: row.division, rating: row.rating, minutes: 0, connections: [] };
        controllers.set(row.cid, controller);
        controller.division ??= row.division;
        controller.rating = row.rating ?? controller.rating;
        controller.connections.push({ callsign: row.callsign, logon_at: row.logon_at, last_seen_at: row.last_seen_at, online: row.online, plugin: row.plugin });
        // Minutes inside the range, for the total shown beside the name.
        const start = Math.max(row.logon_at.getTime(), Date.parse(from));
        const end = Math.min(row.last_seen_at.getTime(), Date.parse(to));
        controller.minutes += Math.max(0, Math.round((end - start) / 60_000));
      }

      return { from, to, controllers: [...controllers.values()] };
    });
  });
}
