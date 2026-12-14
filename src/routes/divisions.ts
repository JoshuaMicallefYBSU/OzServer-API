import { createHash, randomBytes } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { tokenMatches } from "../auth.js";
import { config } from "../config.js";
import { pool } from "../db.js";
import { REGIONS } from "../regions.js";
import { allControllers, filteredStats, roundup, type Filter, type Period } from "../division-stats.js";
import { cachedControllerStats } from "./sessions.js";

// Each division's public stats, under the short code the console gives it (migrations/021_divisions.sql):
//
//   GET /stats              every division, with where its stats are
//   GET /stats/{code}       one division (PAC, NZ, MEX - any case): its controller figures
//
// Served at the root, not under /api/v1: api.ozserver.org/stats/PAC is the address divisions are
// given. Positions and counts only, never people, as on the homepage - except:
//
//   GET /stats/{code}/cid/{cid}         one controller's own figures
//   GET /stats/{code}/all-controllers   every controller's, by CID
//   GET /stats/{code}/roundup           the period's coverage and top controllers, connections and
//                                       positions, for the OzSystems bot's weekly message
//
// which name people, and need one of that division's keys as a bearer token
// (migrations/022_division_tokens.sql). A key opens its own division and no other.
//
// The codes and keys are managed from the website's /console (Divisions), through the
// CONSOLE_TOKEN-gated /api/v1/admin/divisions routes.

type Division = { region: string; name: string; code: string; updated_at: Date };

const CODE = /^[A-Z0-9]{2,10}$/;
const codeSchema = z.object({
  code: z.string().trim().transform(value => value.toUpperCase()).refine(value => CODE.test(value), "2-10 letters or digits.")
});

async function divisions(): Promise<Division[]> {
  return (await pool.query<Division>("SELECT region,name,code,updated_at FROM divisions ORDER BY name")).rows;
}

function described(division: Division) {
  return {
    code: division.code,
    name: division.name,
    region: division.region,
    region_label: REGIONS.find(region => region.value === division.region)?.label ?? division.region,
    url: `/stats/${division.code}`
  };
}

// The period asked for: ?days= (1-3660, 30 by default) back from now, or ?from= and ?to= (dates or
// times, ISO 8601; to defaults to now). Null when it makes no sense.
const MAX_DAYS = 3660;
const DAY_MS = 86_400_000;
function period(query: Record<string, unknown>): Period | null {
  const to = typeof query.to === "string" ? new Date(query.to) : new Date();
  let from: Date;
  if (typeof query.from === "string") from = new Date(query.from);
  else {
    const days = query.days === undefined ? 30 : Number(query.days);
    if (!Number.isFinite(days) || days < 1 || days > MAX_DAYS) return null;
    from = new Date(to.getTime() - days * DAY_MS);
  }
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from >= to || to.getTime() - from.getTime() > MAX_DAYS * DAY_MS) return null;
  return { from, to };
}

// Answers kept for a minute, by address: the figures only move as fast as the recorder.
const ANSWER_MS = 60_000;
const answers = new Map<string, { expires: number; value: unknown }>();
async function remembered(key: string, make: () => Promise<unknown>): Promise<unknown> {
  const hit = answers.get(key);
  if (hit && hit.expires > Date.now()) return hit.value;
  const value = await make();
  if (answers.size > 500) answers.clear();
  answers.set(key, { expires: Date.now() + ANSWER_MS, value });
  return value;
}

// Whether the request carries a key of this division's, not revoked: its own bearer token. The
// console's token is taken too. Records when the key was last used.
const hashOf = (token: string) => createHash("sha256").update(token).digest("hex");
async function holdsKey(request: FastifyRequest, division: Division): Promise<boolean> {
  const header = request.headers.authorization;
  const presented = header?.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : undefined;
  if (!presented) return false;
  if (config.CONSOLE_TOKEN && tokenMatches(presented, config.CONSOLE_TOKEN)) return true;
  const row = (await pool.query<{ id: string }>(
    `UPDATE division_tokens SET last_used_at=now()
      WHERE token_hash=$1 AND region=$2 AND revoked_at IS NULL RETURNING id`, [hashOf(presented), division.region])).rows[0];
  return !!row;
}

// A key's first characters, shown in the console so it can be recognised: "ozs_pac_1a2b".
const prefixOf = (token: string) => token.slice(0, token.indexOf("_", 4) + 5);

async function divisionByCode(value: string): Promise<Division | null> {
  const code = value.toUpperCase();
  if (!CODE.test(code)) return null;
  return (await divisions()).find(row => row.code === code) ?? null;
}

export async function publicDivisionRoutes(app: FastifyInstance): Promise<void> {
  app.get("/stats", async () => (await divisions()).map(described));

  app.get<{ Params: { division: string } }>("/stats/:division", async (request, reply) => {
    const code = request.params.division.toUpperCase();
    if (!CODE.test(code)) return reply.code(404).send({ message: "No division has that code." });
    const division = (await divisions()).find(row => row.code === code);
    if (!division) return reply.code(404).send({ message: "No division has that code." });

    const stats = await cachedControllerStats();
    return {
      division: described(division),
      controllers: { days: stats.days, ...(stats.regions[division.region] as object | undefined ?? {}) }
    };
  });
  // One position, some position types, one controller, or every controller in the division.
  //   /stats/PAC/callsign/ml-gun_ctr    /stats/PAC/facility/ctr,fss
  //   /stats/PAC/cid/1342084            /stats/PAC/all-controllers
  const answer = async (request: FastifyRequest, reply: FastifyReply, filter: Filter | "all-controllers" | "roundup") => {
    const params = request.params as { division: string };
    const division = await divisionByCode(params.division);
    if (!division) return reply.code(404).send({ message: "No division has that code." });
    // A controller's own figures, or everyone's by CID: the division's key only.
    if ((filter === "all-controllers" || filter === "roundup" || filter.kind === "cid") && !(await holdsKey(request, division))) {
      return reply.code(401).send({ message: `A ${division.name} key is required, as a bearer token.` });
    }
    const asked = period(request.query as Record<string, unknown>);
    if (!asked) return reply.code(400).send({ message: "days must be 1-3660, or from and to dates with from first and at most 3660 days apart." });
    const key = `${division.code}|${JSON.stringify(filter)}|${Math.floor(asked.from.getTime() / ANSWER_MS)}|${Math.floor(asked.to.getTime() / ANSWER_MS)}`;
    const figures = await remembered(key, () => filter === "all-controllers" ? allControllers(division.name, asked)
      : filter === "roundup" ? roundup(division.name, asked)
      : filteredStats(division.name, filter, asked));
    return {
      division: described(division),
      ...(typeof filter === "string" ? { filter: { kind: filter } } : { filter }),
      from: asked.from, to: asked.to,
      ...(figures as object)
    };
  };

  app.get<{ Params: { division: string; callsign: string } }>("/stats/:division/callsign/:callsign", (request, reply) => {
    const callsign = request.params.callsign.toUpperCase();
    if (!/^[A-Z0-9_-]{2,20}$/.test(callsign)) return reply.code(400).send({ message: "That is not a callsign." });
    return answer(request, reply, { kind: "callsign", callsign });
  });

  app.get<{ Params: { division: string; types: string } }>("/stats/:division/facility/:types", (request, reply) => {
    const suffixes = [...new Set(request.params.types.toUpperCase().split(",").map(type => type.trim()).filter(Boolean))];
    if (suffixes.length === 0 || suffixes.length > 10 || suffixes.some(type => !/^[A-Z]{2,4}$/.test(type))) {
      return reply.code(400).send({ message: "List callsign suffixes, separated by commas: ctr,fss." });
    }
    return answer(request, reply, { kind: "facility", suffixes });
  });

  app.get<{ Params: { division: string; cid: string } }>("/stats/:division/cid/:cid", (request, reply) => {
    if (!/^[0-9]{1,9}$/.test(request.params.cid)) return reply.code(400).send({ message: "A CID is a number." });
    return answer(request, reply, { kind: "cid", cid: Number(request.params.cid) });
  });

  app.get<{ Params: { division: string } }>("/stats/:division/all-controllers", (request, reply) =>
    answer(request, reply, "all-controllers"));

  app.get<{ Params: { division: string } }>("/stats/:division/roundup", (request, reply) =>
    answer(request, reply, "roundup"));
}

// CONSOLE_TOKEN, as a bearer token; 404 without one configured, as the console's message routes.
export async function consoleAuth(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  if (!config.CONSOLE_TOKEN) return reply.code(404).send({ message: "Not found." });
  const header = request.headers.authorization;
  const presented = header?.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : undefined;
  if (!tokenMatches(presented, config.CONSOLE_TOKEN)) {
    return reply.code(401).send({ message: "A valid console token is required." });
  }
}

export async function adminDivisionRoutes(app: FastifyInstance): Promise<void> {
  await app.register(async admin => {
    admin.addHook("preHandler", consoleAuth);

    // Each division, with its keys in use - never the keys themselves, which are shown once.
    admin.get("/admin/divisions", async () => {
      const tokens = (await pool.query<{ id: string; region: string; label: string; prefix: string; created_at: Date; last_used_at: Date | null }>(
        "SELECT id,region,label,prefix,created_at,last_used_at FROM division_tokens WHERE revoked_at IS NULL ORDER BY created_at")).rows;
      return (await divisions()).map(division => ({
        ...described(division), updated_at: division.updated_at,
        tokens: tokens.filter(token => token.region === division.region)
          .map(({ region: _region, ...token }) => ({ ...token, id: Number(token.id) }))
      }));
    });

    // A new key for a division. The answer is the only time the key itself is sent.
    admin.post<{ Params: { region: string } }>("/admin/divisions/:region/tokens", async (request, reply) => {
      const body = z.object({ label: z.string().trim().min(1).max(80) }).safeParse(request.body);
      if (!body.success) return reply.code(400).send({ message: "Give the key a label of up to 80 characters: who it is for." });
      const division = (await divisions()).find(row => row.region === request.params.region);
      if (!division) return reply.code(404).send({ message: "No such division." });
      const token = `ozs_${division.code.toLowerCase()}_${randomBytes(24).toString("hex")}`;
      const row = (await pool.query<{ id: string; created_at: Date }>(
        "INSERT INTO division_tokens (region,label,token_hash,prefix) VALUES ($1,$2,$3,$4) RETURNING id,created_at",
        [division.region, body.data.label, hashOf(token), prefixOf(token)])).rows[0]!;
      return reply.code(201).send({
        id: Number(row.id), label: body.data.label, prefix: prefixOf(token), created_at: row.created_at, last_used_at: null, token
      });
    });

    // Revokes a key: it stops working at once.
    admin.delete<{ Params: { region: string; id: string } }>("/admin/divisions/:region/tokens/:id", async (request, reply) => {
      if (!/^[0-9]{1,15}$/.test(request.params.id)) return reply.code(404).send({ message: "No such key." });
      const row = (await pool.query(
        "UPDATE division_tokens SET revoked_at=now() WHERE id=$1 AND region=$2 AND revoked_at IS NULL RETURNING id",
        [request.params.id, request.params.region])).rows[0];
      if (!row) return reply.code(404).send({ message: "No such key." });
      return { revoked: true };
    });

    admin.put<{ Params: { region: string } }>("/admin/divisions/:region", async (request, reply) => {
      const body = codeSchema.safeParse(request.body);
      if (!body.success) return reply.code(400).send({ message: "The code must be 2-10 letters or digits." });

      try {
        const row = (await pool.query<Division>(
          "UPDATE divisions SET code=$2, updated_at=now() WHERE region=$1 RETURNING region,name,code,updated_at",
          [request.params.region, body.data.code])).rows[0];
        if (!row) return reply.code(404).send({ message: "No such division." });
        return { ...described(row), updated_at: row.updated_at };
      } catch (error) {
        if ((error as { code?: string }).code === "23505") {
          return reply.code(409).send({ message: `Another division already uses ${body.data.code}.` });
        }
        throw error;
      }
    });
  });
}
