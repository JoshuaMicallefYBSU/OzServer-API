import type { FastifyBaseLogger } from "fastify";
import { reportServerError } from "./alerts.js";
import { config } from "./config.js";
import { pool } from "./db.js";
import { vatsimData, type Controller } from "./vatsim.js";

// Records every controller connection OzServer tracks on the live network, for the website's
// /my-stats (routes/sessions.ts, migrations/020_controller_sessions.sql).
//
// Every SESSION_INTERVAL_SECONDS, from the VATSIM feed: each connected controller whose callsign is
// one of the dataset's sectors, or who is running the plugin, has their connection's row brought up
// to date. Plugin or not - the plugin badge says which. What each one holds comes from what
// OzServer already knows:
//
//   tags     flight_data_records' tracking controller, which plugin users report for every tag
//            they can see, a controller without the plugin's included (live-stats.ts reads the same).
//            A tag counts once it has been held HELD_SECONDS, and once per connection.
//   sectors  sector_ownerships for plugin users, network_controllers for the others.

// The division each region's controllers belong to (regions.ts).
export const DIVISIONS: Record<string, string> = { australia: "VATPAC", "new-zealand": "VATNZ", mexico: "VATMEX" };

// A tag must be held this long to count as controlled.
export const HELD_SECONDS = 60;
// A tag gone from a controller for longer than this starts its minute again when it returns.
const TAG_GAP_SECONDS = 90;
// How recently a plugin must have called, and a flight record been reported, to count now.
const PLUGIN_RECENT_SECONDS = 120;
const FLIGHT_RECENT_SECONDS = 120;
const NETWORK_RECENT_SECONDS = 60;

// DEL/GND/TWR, APP/DEP, ENR or FMP, from the callsign's suffix: the groups /my-stats adds hours up by.
export function facilityType(callsign: string): string {
  const suffix = callsign.toUpperCase().split("_").pop() ?? "";
  if (["DEL", "GND", "TWR", "RMP"].includes(suffix)) return "DEL/GND/TWR";
  if (["APP", "DEP"].includes(suffix)) return "APP/DEP";
  if (["CTR", "FSS"].includes(suffix)) return "ENR";
  if (suffix === "FMP") return "FMP";
  return "Other";
}

// One pass. `controllers` is the feed's list; exported with `now` so the tests can drive it.
export async function recordSessions(controllers: Controller[], now = new Date()): Promise<number> {
  const [sectorRows, pluginRows] = await Promise.all([
    pool.query<{ callsign: string; region: string | null }>(
      "SELECT DISTINCT ON (upper(callsign)) upper(callsign) AS callsign, region FROM sectors WHERE callsign IS NOT NULL ORDER BY upper(callsign), name"),
    pool.query<{ cid: number; callsign: string }>(
      `SELECT DISTINCT controller_cid AS cid, upper(controller_callsign) AS callsign FROM plugin_clients
        WHERE server='live' AND last_seen_at >= $1::timestamptz - make_interval(secs => $2)`, [now, PLUGIN_RECENT_SECONDS])
  ]);
  const regions = new Map(sectorRows.rows.map(row => [row.callsign, row.region]));
  const plugin = new Set(pluginRows.rows.map(row => `${row.cid}|${row.callsign}`));

  const tracked = controllers
    .map(controller => ({ ...controller, callsign: controller.callsign.toUpperCase() }))
    .filter(controller => (controller.facility ?? 0) > 0 && controller.logon_time
      && !Number.isNaN(Date.parse(controller.logon_time))
      && (regions.has(controller.callsign) || plugin.has(`${controller.cid}|${controller.callsign}`)));
  if (tracked.length === 0) return 0;

  const sessions = (await pool.query<{ id: string; cid: number; callsign: string }>(
    `INSERT INTO controller_sessions (cid,callsign,division,rating,facility,logon_at,last_seen_at,plugin)
     SELECT cid,callsign,division,rating,facility,logon_at,$8,plugin
       FROM unnest($1::int[],$2::text[],$3::text[],$4::int[],$5::int[],$6::timestamptz[],$7::bool[])
         AS t(cid,callsign,division,rating,facility,logon_at,plugin)
     ON CONFLICT (cid,callsign,logon_at) DO UPDATE SET
       last_seen_at=EXCLUDED.last_seen_at, rating=EXCLUDED.rating, facility=EXCLUDED.facility,
       division=COALESCE(EXCLUDED.division, controller_sessions.division),
       plugin=controller_sessions.plugin OR EXCLUDED.plugin
     RETURNING id,cid,callsign`,
    [tracked.map(c => c.cid), tracked.map(c => c.callsign),
      tracked.map(c => DIVISIONS[regions.get(c.callsign) ?? ""] ?? null),
      tracked.map(c => c.rating ?? null), tracked.map(c => c.facility ?? null),
      tracked.map(c => new Date(c.logon_time!).toISOString()),
      tracked.map(c => plugin.has(`${c.cid}|${c.callsign}`)), now])).rows;

  // Each one's name, as the feed has it now (migrations/025_controller_names.sql). A controller who
  // has VATSIM show their CID in place of a name has nothing to store.
  const named = [...new Map(tracked
    .map(c => ({ cid: c.cid, name: (c.name ?? "").trim() }))
    .filter(c => c.name && c.name !== String(c.cid))
    .map(c => [c.cid, c])).values()];
  if (named.length > 0) {
    await pool.query(
      `INSERT INTO controller_names (cid,name,updated_at)
       SELECT cid,name,$3 FROM unnest($1::int[],$2::text[]) AS t(cid,name)
       ON CONFLICT (cid) DO UPDATE SET name=EXCLUDED.name, updated_at=EXCLUDED.updated_at
         WHERE controller_names.name IS DISTINCT FROM EXCLUDED.name OR controller_names.updated_at < EXCLUDED.updated_at - interval '1 hour'`,
      [named.map(c => c.cid), named.map(c => c.name.slice(0, 120)), now]);
  }

  const byCallsign = new Map(sessions.map(session => [session.callsign, session]));

  // Sectors: OzServer's own record for plugin users, what vatSys shows the others working.
  const [owned, network] = await Promise.all([
    pool.query<{ cid: number; callsign: string; name: string }>(
      `SELECT o.controller_cid AS cid, upper(o.controller_callsign) AS callsign, s.name
         FROM sector_ownerships o JOIN sectors s ON s.id=o.sector_id
        WHERE o.server='live' ORDER BY s.name`),
    pool.query<{ callsign: string; sectors: string[] }>(
      `SELECT upper(callsign) AS callsign, sectors FROM network_controllers
        WHERE server='live' AND last_seen_at >= $1::timestamptz - make_interval(secs => $2)`, [now, NETWORK_RECENT_SECONDS])
  ]);
  const worked = new Map<string, string[]>();
  const add = (id: string, names: string[]) => {
    const list = worked.get(id) ?? [];
    for (const name of names) if (!list.includes(name)) list.push(name);
    worked.set(id, list);
  };
  for (const row of owned.rows) {
    const session = byCallsign.get(row.callsign);
    if (session && session.cid === row.cid) add(session.id, [row.name]);
  }
  for (const row of network.rows) {
    const session = byCallsign.get(row.callsign);
    if (session && Array.isArray(row.sectors)) add(session.id, row.sectors.filter(name => typeof name === "string"));
  }
  if (worked.size > 0) {
    await pool.query(
      `UPDATE controller_sessions c
          SET sectors = c.sectors || COALESCE((SELECT jsonb_agg(e.name ORDER BY e.ord)
                                                 FROM jsonb_array_elements_text(t.names) WITH ORDINALITY AS e(name,ord)
                                                WHERE NOT c.sectors ? e.name), '[]'::jsonb)
         FROM unnest($1::bigint[],$2::jsonb[]) AS t(id,names)
        WHERE c.id=t.id`,
      [[...worked.keys()], [...worked.values()].map(names => JSON.stringify(names))]);
  }

  // Tags: who is tracking each flight now.
  const flights = (await pool.query<{ tracker: string; callsign: string }>(
    `SELECT upper(COALESCE(NULLIF(data->>'tracked_by',''), controlling_callsign)) AS tracker, callsign
       FROM flight_data_records
      WHERE server='live' AND last_seen_at >= $1::timestamptz - make_interval(secs => $2)
        AND COALESCE(data->>'state','') <> 'STATE_FINISHED'
        AND COALESCE(NULLIF(data->>'tracked_by',''), controlling_callsign) IS NOT NULL`,
    [now, FLIGHT_RECENT_SECONDS])).rows;
  await countHandoffs(flights, byCallsign);

  const held = flights
    .map(flight => ({ session: byCallsign.get(flight.tracker), flight: flight.callsign.toUpperCase() }))
    .filter((entry): entry is { session: { id: string; cid: number; callsign: string }; flight: string } => !!entry.session);
  if (held.length === 0) return sessions.length;

  await pool.query(
    `INSERT INTO controller_session_tags (session_id,flight,first_seen_at,last_seen_at)
     SELECT id,flight,$3,$3 FROM unnest($1::bigint[],$2::text[]) AS t(id,flight)
     ON CONFLICT (session_id,flight) DO UPDATE SET
       first_seen_at = CASE WHEN controller_session_tags.last_seen_at < $3::timestamptz - make_interval(secs => $4)
                            THEN $3 ELSE controller_session_tags.first_seen_at END,
       last_seen_at = $3,
       counted_at = COALESCE(controller_session_tags.counted_at,
         CASE WHEN controller_session_tags.last_seen_at >= $3::timestamptz - make_interval(secs => $4)
               AND controller_session_tags.first_seen_at <= $3::timestamptz - make_interval(secs => $5)
              THEN $3::timestamptz END)`,
    [held.map(entry => entry.session.id), held.map(entry => entry.flight), now, TAG_GAP_SECONDS, HELD_SECONDS]);

  const counts = new Map<string, number>();
  for (const entry of held) counts.set(entry.session.id, (counts.get(entry.session.id) ?? 0) + 1);
  await pool.query(
    `UPDATE controller_sessions c
        SET tags_controlled = (SELECT count(*) FROM controller_session_tags t WHERE t.session_id=c.id AND t.counted_at IS NOT NULL),
            peak_tags = GREATEST(c.peak_tags, x.held)
       FROM unnest($1::bigint[],$2::int[]) AS x(id,held)
      WHERE c.id=x.id`,
    [[...counts.keys()], [...counts.values()]]);

  return sessions.length;
}

// Who was tracking each flight at the last pass. A flight whose tracker is a different controller
// now was handed straight from one to the other; one that went untracked in between was dropped
// and picked up, which is no handoff, and is no longer in here by then. Held in memory: a restart
// misses at most the handoffs of one pass.
const lastTracker = new Map<string, string>();

async function countHandoffs(flights: Array<{ tracker: string; callsign: string }>,
  byCallsign: Map<string, { id: string }>): Promise<void> {
  const out = new Map<string, number>();
  const into = new Map<string, number>();
  const bump = (counts: Map<string, number>, id: string | undefined) => { if (id) counts.set(id, (counts.get(id) ?? 0) + 1); };
  const now = new Map<string, string>();
  for (const flight of flights) {
    const callsign = flight.callsign.toUpperCase();
    now.set(callsign, flight.tracker);
    const before = lastTracker.get(callsign);
    if (before && before !== flight.tracker) {
      bump(out, byCallsign.get(before)?.id);
      bump(into, byCallsign.get(flight.tracker)?.id);
    }
  }
  lastTracker.clear();
  for (const [callsign, tracker] of now) lastTracker.set(callsign, tracker);

  const ids = [...new Set([...out.keys(), ...into.keys()])];
  if (ids.length === 0) return;
  await pool.query(
    `UPDATE controller_sessions c SET handoffs_out=c.handoffs_out+x.out_count, handoffs_in=c.handoffs_in+x.in_count
       FROM unnest($1::bigint[],$2::int[],$3::int[]) AS x(id,out_count,in_count) WHERE c.id=x.id`,
    [ids, ids.map(id => out.get(id) ?? 0), ids.map(id => into.get(id) ?? 0)]);
}

// Starts the recorder. Returns a stop function. Does nothing with RECORD_SESSIONS off.
export function startSessionRecorder(log: FastifyBaseLogger): () => void {
  if (!config.RECORD_SESSIONS) return () => {};
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const feed = await vatsimData();
      // No feed, not an empty network: nothing is moved on, so nobody's connection grows meanwhile.
      if (feed?.controllers) await recordSessions(feed.controllers);
    } catch (error) {
      log.error(error);
      reportServerError("session recording", error);
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => void tick(), config.SESSION_INTERVAL_SECONDS * 1000);
  timer.unref();
  return () => clearInterval(timer);
}
