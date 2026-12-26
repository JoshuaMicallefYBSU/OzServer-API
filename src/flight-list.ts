import { promisify } from "node:util";
import { gzip } from "node:zlib";
import type { Server } from "./auth.js";
import { pool } from "./db.js";

// GET /fdr/sync?view=state, the list every plugin reads every few seconds. The answer is the same for
// everyone on a server, so it is built once and shared, and so is its compressed copy.
//
// Old for a second at most, and that only for positions: anything a controller would notice - who
// has a flight, its state, its label - drops the shared copy as it is stored (flight-signals.ts),
// and the next request builds a new one.
const SHARED_FOR_MS = 1_000;

// What the state view leaves out of each record: the flight plan as filed, its route, and the parts
// of the position only the map draws. A list of what to drop rather than what to keep, so a field
// added to the push later is served until somebody decides it is bulk. Whatever the plugin's poll
// reads must stay off it - LabelStateMirror and FdrResumeActivation in the plugin: the controller,
// state, cleared level, scratchpad and global ops, deviations, SSR code, ETD/ATD, authority sector,
// lat/lon, ground speed and on_ground.
export const STATE_VIEW_OMITS = [
  "route_points", "route_next_index", "route", "sid_star_string", "runway_string", "departure_runway",
  "remarks", "flight_rules", "aircraft_type", "aircraft_wake", "aircraft_equip", "aircraft_surv_equip",
  "aircraft_count", "dep_airport", "des_airport", "dep_lat", "dep_lon", "des_lat", "des_lon",
  "rfl", "tas", "eta", "eet_minutes", "text_only", "receive_only",
  "altitude", "heading", "vertical_rate", "surveillance"
];

export async function readFlightList(server: Server, omit: string[]): Promise<Array<Record<string, unknown>>> {
  return (await pool.query(
    `SELECT callsign,controlling_cid,controlling_callsign,current_sector,last_seen_at,data - $2::text[] AS data
       FROM flight_data_records WHERE server=$1 ORDER BY callsign`, [server, omit])).rows.map(row => ({
         ...row.data, callsign: row.callsign, controlling_cid: row.controlling_cid,
         controlling_callsign: row.controlling_callsign, current_sector: row.current_sector, last_seen_at: row.last_seen_at }));
}

export type SharedList = { json: Buffer; gzipped: () => Promise<Buffer> };

const compress = promisify(gzip);

// `build` and `now` are parameters for flight-list.test.ts.
export class SharedFlightLists {
  private readonly held = new Map<Server, { list: Promise<SharedList>; builtAt: number; done: boolean }>();

  constructor(private readonly build: (server: Server) => Promise<unknown>, private readonly now: () => number = Date.now) {}

  get(server: Server): Promise<SharedList> {
    const held = this.held.get(server);
    // One still being built is shared however long it takes: a slow database is not asked again by
    // every plugin waiting on it. A change stored meanwhile has dropped it (drop).
    if (held && (!held.done || this.now() - held.builtAt < SHARED_FOR_MS)) return held.list;

    const entry = { list: this.make(server), builtAt: this.now(), done: false };
    this.held.set(server, entry);
    entry.list.then(() => { entry.done = true; }, () => {
      // Not kept: the next request tries again.
      if (this.held.get(server) === entry) this.held.delete(server);
    });
    return entry.list;
  }

  drop(server: Server): void {
    this.held.delete(server);
  }

  private async make(server: Server): Promise<SharedList> {
    const json = Buffer.from(JSON.stringify(await this.build(server)));
    let packed: Promise<Buffer> | null = null;
    return { json, gzipped: () => packed ??= compress(json) };
  }
}

export const sharedFlightLists = new SharedFlightLists(server => readFlightList(server, STATE_VIEW_OMITS));
