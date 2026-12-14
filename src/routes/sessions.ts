import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { tokenMatches } from "../auth.js";
import { config } from "../config.js";
import { pool } from "../db.js";
import { eventSlugs } from "../records.js";
import { DIVISIONS, facilityType } from "../sessions.js";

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

// The homepage's controller figures, for each region: what its positions were worked for over the
// last STATS_DAYS days. Positions, not people - nobody's connections are listed for anyone else
// (/my-stats is the only place a controller's own are) - except the region's two record holders, the
// longest connection and the most tags over one, named by CID and their first name as VATSIM gave it
// (controller_names, once saved). Public, like /map, and cached.
const STATS_DAYS = 30;
const STATS_CACHE_MS = 60_000;
let statsCache: { expires: number; value: Awaited<ReturnType<typeof controllerStats>> } | null = null;

export async function controllerStats() {
  const rows = (await pool.query<{ division: string; cid: number; callsign: string; logon_at: Date; last_seen_at: Date;
    tags_controlled: number; minutes_in: number }>(
    `SELECT division, cid, callsign, logon_at, last_seen_at, tags_controlled,
            EXTRACT(EPOCH FROM (last_seen_at - GREATEST(logon_at, now() - make_interval(days => $1)))) / 60 AS minutes_in
       FROM controller_sessions
      WHERE last_seen_at >= now() - make_interval(days => $1) AND division IS NOT NULL`, [STATS_DAYS])).rows;

  const regions: Record<string, unknown> = {};
  const names = new Map((await pool.query<{ cid: number; name: string }>("SELECT cid,name FROM controller_names")).rows
    .map(row => [row.cid, row.name.trim().split(/\s+/)[0] || null]));
  const who = (row: { cid: number }) => ({ cid: row.cid, first_name: names.get(row.cid) ?? null });
  for (const [region, division] of Object.entries(DIVISIONS)) {
    const own = rows.filter(row => row.division === division);
    const byPosition = new Map<string, number>();
    for (const row of own) byPosition.set(row.callsign, (byPosition.get(row.callsign) ?? 0) + Number(row.minutes_in));
    const minutes = (row: typeof own[number]) => Math.round((row.last_seen_at.getTime() - row.logon_at.getTime()) / 60_000);
    const longest = own.reduce<typeof own[number] | null>((best, row) => !best || minutes(row) > minutes(best) ? row : best, null);
    const busiest = own.reduce<typeof own[number] | null>((best, row) =>
      row.tags_controlled > (best?.tags_controlled ?? 0) ? row : best, null);
    const total = own.reduce((sum, row) => sum + Number(row.minutes_in), 0);
    // Hours by kind of position: aerodrome (DEL, GND, TWR), terminal (APP, DEP) and enroute (CTR,
    // FSS, and FMP with it).
    const byType: Record<string, number> = { ADC: 0, TCU: 0, ENR: 0 };
    for (const row of own) {
      const type = { "DEL/GND/TWR": "ADC", "APP/DEP": "TCU", ENR: "ENR", FMP: "ENR" }[facilityType(row.callsign)];
      if (type) byType[type] = (byType[type] ?? 0) + Number(row.minutes_in);
    }
    regions[region] = {
      hours: Math.round(total / 6) / 10,
      connections: own.length,
      // How many people those connections were: a count, never who.
      controllers: new Set(own.map(row => row.cid)).size,
      types: Object.fromEntries(Object.entries(byType).map(([type, minutes]) => [type, Math.round(minutes / 6) / 10])),
      top_positions: [...byPosition].sort((a, b) => b[1] - a[1]).slice(0, 3)
        .map(([callsign, total]) => ({ callsign, hours: Math.round(total / 6) / 10 })),
      longest: longest && { callsign: longest.callsign, minutes: minutes(longest), logon_at: longest.logon_at, ...who(longest) },
      // Tags controlled over the whole connection, each held a minute or more and counted once: not
      // the most held at one time (peak_tags).
      most_tags: busiest && { callsign: busiest.callsign, tags: busiest.tags_controlled, logon_at: busiest.logon_at, ...who(busiest) }
    };
  }
  return { days: STATS_DAYS, regions };
}

// controllerStats, kept for STATS_CACHE_MS: the homepage and /stats/{code} both read it.
export async function cachedControllerStats(): Promise<Awaited<ReturnType<typeof controllerStats>>> {
  if (!statsCache || statsCache.expires <= Date.now()) {
    statsCache = { expires: Date.now() + STATS_CACHE_MS, value: await controllerStats() };
  }
  return statsCache.value;
}

export async function publicSessionRoutes(app: FastifyInstance): Promise<void> {
  app.get("/map/controller-stats", () => cachedControllerStats());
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
