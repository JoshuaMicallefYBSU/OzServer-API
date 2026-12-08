import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { tokenMatches } from "../auth.js";
import { config } from "../config.js";
import { pool } from "../db.js";
import { eventSlugs } from "../records.js";
import { facilityType } from "../sessions.js";

// One controller's connections (sessions.ts), for the website's /my-stats. Only the website's
// server calls it, with SESSIONS_TOKEN (or CONSOLE_TOKEN), for the CID of whoever is signed in
// there: a controller sees their own and nobody else's, so it is never public.

// Answering since this long ago: still connected, as far as the recorder knows.
const ONLINE_SECONDS = 90;

const querySchema = z.object({
  cid: z.coerce.number().int().positive().max(99_999_999),
  limit: z.coerce.number().int().min(1).max(5000).default(2000)
});

async function sessionsAuth(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  const accepted = [config.SESSIONS_TOKEN, config.CONSOLE_TOKEN].filter((token): token is string => !!token);
  if (accepted.length === 0) return reply.code(404).send({ message: "Not found." });
  const header = request.headers.authorization;
  const presented = header?.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : undefined;
  if (!accepted.some(token => tokenMatches(presented, token))) {
    return reply.code(401).send({ message: "A valid sessions token is required." });
  }
}

export async function sessionRoutes(app: FastifyInstance): Promise<void> {
  await app.register(async gated => {
    gated.addHook("preHandler", sessionsAuth);

    gated.get("/controller-sessions", async (request, reply) => {
      const query = querySchema.safeParse(request.query);
      if (!query.success) return reply.code(400).send({ message: "cid is required; limit must be 1-5000." });

      const [rows, events, tags] = await Promise.all([
        pool.query(
          `SELECT s.id, s.callsign, s.division, s.rating, s.logon_at, s.last_seen_at, s.plugin, s.sectors,
                  s.tags_controlled, s.peak_tags, s.handoffs_out, s.handoffs_in,
                  s.last_seen_at >= now() - make_interval(secs => $3) AS online,
                  (SELECT json_build_object('at', b.hour, 'tags', b.tags)
                     FROM (SELECT date_trunc('hour', counted_at) AS hour, count(*)::int AS tags
                             FROM controller_session_tags
                            WHERE session_id=s.id AND counted_at IS NOT NULL
                            GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT 1) b) AS busiest_hour
             FROM controller_sessions s
            WHERE s.cid=$1
            ORDER BY s.logon_at DESC
            LIMIT $2`,
          [query.data.cid, query.data.limit, ONLINE_SECONDS]),
        // Every event: a slug depends on the others of its name that day (records.ts).
        pool.query<{ id: number; name: string; start_time: Date; end_time: Date }>(
          "SELECT id,name,start_time,end_time FROM record_events"),
        // When each counted tag became theirs, for the tags inside each event's window.
        pool.query<{ session_id: string; counted_at: Date }>(
          `SELECT t.session_id, t.counted_at FROM controller_session_tags t JOIN controller_sessions s ON s.id=t.session_id
            WHERE s.cid=$1 AND t.counted_at IS NOT NULL`, [query.data.cid])
      ]);

      const counted = new Map<string, number[]>();
      for (const tag of tags.rows) {
        const list = counted.get(String(tag.session_id)) ?? [];
        list.push(tag.counted_at.getTime());
        counted.set(String(tag.session_id), list);
      }

      const slugs = eventSlugs(events.rows);
      return rows.rows.map(row => {
        const from = (row.logon_at as Date).getTime();
        const to = (row.last_seen_at as Date).getTime();
        return {
          id: Number(row.id),
          callsign: row.callsign,
          division: row.division,
          facility_type: facilityType(row.callsign),
          rating: row.rating,
          logon_at: row.logon_at,
          last_seen_at: row.last_seen_at,
          minutes: Math.max(0, Math.round((to - from) / 60_000)),
          online: row.online,
          plugin: row.plugin,
          sectors: row.sectors,
          tags_controlled: row.tags_controlled,
          peak_tags: row.peak_tags,
          handoffs_out: row.handoffs_out,
          handoffs_in: row.handoffs_in,
          busiest_hour: row.busiest_hour,
          // The division's events the connection overlapped, with where their recording is, and the
          // tags that became theirs inside the event's own window.
          events: events.rows
            .filter(event => event.start_time.getTime() < to && event.end_time.getTime() > from)
            .sort((a, b) => a.start_time.getTime() - b.start_time.getTime())
            .map(event => ({
              id: event.id, name: event.name, slug: slugs.get(event.id) ?? null,
              start_time: event.start_time, end_time: event.end_time,
              tags: (counted.get(String(row.id)) ?? [])
                .filter(at => at >= event.start_time.getTime() && at <= event.end_time.getTime()).length
            }))
        };
      });
    });
  });
}
