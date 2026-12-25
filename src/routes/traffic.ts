import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { pool } from "../db.js";
import { endpointInfo, flushTraffic, TRAFFIC_GROUPS } from "../traffic.js";
import { consoleAuth } from "./divisions.js";

// How long api_traffic is kept (maintenance.ts), and so the furthest back it can be asked for.
export const TRAFFIC_RETAIN_DAYS = 90;

const hoursSchema = z.coerce.number().int().min(1).max(TRAFFIC_RETAIN_DAYS * 24).default(24);

export async function adminTrafficRoutes(app: FastifyInstance): Promise<void> {
  await app.register(async admin => {
    admin.addHook("preHandler", consoleAuth);

    // What each endpoint was asked and how much data it moved over the last ?hours=, in the groups
    // the console shows, the most data first. Counted by the clock hour, so the oldest hour counts
    // whole.
    admin.get<{ Querystring: { hours?: string } }>("/admin/traffic", async (request, reply) => {
      const hours = hoursSchema.safeParse(request.query.hours);
      if (!hours.success) return reply.code(400).send({ message: `hours must be 1-${TRAFFIC_RETAIN_DAYS * 24}.` });

      await flushTraffic();
      const [totals, first] = await Promise.all([
        pool.query<{ endpoint: string; hits: string; bytes_in: string; bytes_out: string }>(
          `SELECT endpoint, sum(hits) AS hits, sum(bytes_in) AS bytes_in, sum(bytes_out) AS bytes_out FROM api_traffic
            WHERE hour >= date_trunc('hour', now() - make_interval(hours => $1)) GROUP BY endpoint`, [hours.data]),
        pool.query<{ since: Date | null }>("SELECT min(hour) AS since FROM api_traffic")
      ]);
      const endpoints = totals.rows.map(row => ({
        endpoint: row.endpoint, ...endpointInfo(row.endpoint),
        hits: Number(row.hits), bytes_in: Number(row.bytes_in), bytes_out: Number(row.bytes_out),
        bytes: Number(row.bytes_in) + Number(row.bytes_out)
      })).sort((a, b) => b.bytes - a.bytes || b.hits - a.hits || a.label.localeCompare(b.label));

      return {
        hours: hours.data,
        // Since when anything has been counted: a longer period than that is not a full one.
        since: first.rows[0]?.since ?? null,
        groups: TRAFFIC_GROUPS.map(group => {
          const own = endpoints.filter(endpoint => endpoint.group === group.id);
          return {
            ...group,
            hits: own.reduce((sum, endpoint) => sum + endpoint.hits, 0),
            bytes: own.reduce((sum, endpoint) => sum + endpoint.bytes, 0),
            endpoints: own.map(({ group: _group, ...endpoint }) => endpoint)
          };
        })
      };
    });
  });
}
