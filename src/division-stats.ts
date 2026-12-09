import { pool } from "./db.js";
import { facilityType } from "./sessions.js";

// The figures behind api.ozserver.org/stats/{code}/... (routes/divisions.ts): a division's recorded
// controller connections (controller_sessions, sessions.ts), narrowed to one position, some position
// types, one controller or none, over a period.
//
// Hours are the time inside the period. Tags, peaks and handoffs belong to whole connections, so a
// connection that crosses the start of the period brings all of its own.

export type Period = { from: Date; to: Date };
export type Filter =
  | { kind: "callsign"; callsign: string }
  | { kind: "facility"; suffixes: string[] }
  | { kind: "cid"; cid: number }
  | { kind: "all" };

type Row = {
  cid: number; callsign: string; rating: number | null; logon_at: Date; last_seen_at: Date; plugin: boolean;
  sectors: string[]; tags_controlled: number; peak_tags: number; handoffs_out: number; handoffs_in: number;
  minutes_in: number;
};

// ADC (DEL, GND, TWR), TCU (APP, DEP), ENR (CTR, FSS, and FMP with it), as the homepage groups them.
const TYPE_GROUP: Record<string, string> = { "DEL/GND/TWR": "ADC", "APP/DEP": "TCU", ENR: "ENR", FMP: "ENR" };
// Connections listed with the figures for one position or one controller.
const SESSION_LIMIT = 200;

const hours = (minutes: number) => Math.round(minutes / 6) / 10;
const minutesOf = (row: Row) => Math.max(0, Math.round((row.last_seen_at.getTime() - row.logon_at.getTime()) / 60_000));

async function rows(divisionName: string, filter: Filter, period: Period): Promise<Row[]> {
  const params: unknown[] = [divisionName, period.from, period.to];
  let where = "";
  if (filter.kind === "callsign") { params.push(filter.callsign.toUpperCase()); where = `AND upper(callsign)=$${params.length}`; }
  if (filter.kind === "cid") { params.push(filter.cid); where = `AND cid=$${params.length}`; }
  if (filter.kind === "facility") {
    params.push(filter.suffixes.map(suffix => suffix.toUpperCase()));
    where = `AND upper(substring(callsign from '_([A-Za-z]+)$')) = ANY($${params.length}::text[])`;
  }
  return (await pool.query<Row>(
    `SELECT cid, callsign, rating, logon_at, last_seen_at, plugin, sectors, tags_controlled, peak_tags, handoffs_out, handoffs_in,
            GREATEST(0, EXTRACT(EPOCH FROM (LEAST(last_seen_at, $3) - GREATEST(logon_at, $2))) / 60)::float AS minutes_in
       FROM controller_sessions
      WHERE division=$1 AND logon_at < $3 AND last_seen_at > $2 ${where}
      ORDER BY logon_at DESC`, params)).rows;
}

function summary(list: Row[]) {
  const total = list.reduce((sum, row) => sum + row.minutes_in, 0);
  const types: Record<string, number> = { ADC: 0, TCU: 0, ENR: 0 };
  const positions = new Map<string, { minutes: number; connections: number }>();
  for (const row of list) {
    const group = TYPE_GROUP[facilityType(row.callsign)];
    if (group) types[group] = (types[group] ?? 0) + row.minutes_in;
    const position = positions.get(row.callsign) ?? { minutes: 0, connections: 0 };
    position.minutes += row.minutes_in;
    position.connections++;
    positions.set(row.callsign, position);
  }
  const best = (score: (row: Row) => number) =>
    list.reduce<Row | null>((top, row) => score(row) > (top ? score(top) : 0) ? row : top, null);
  const longest = best(minutesOf);
  const mostTags = best(row => row.tags_controlled);
  const peak = best(row => row.peak_tags);

  return {
    hours: hours(total),
    connections: list.length,
    controllers: new Set(list.map(row => row.cid)).size,
    tags_controlled: list.reduce((sum, row) => sum + row.tags_controlled, 0),
    handoffs: { out: list.reduce((sum, row) => sum + row.handoffs_out, 0), in: list.reduce((sum, row) => sum + row.handoffs_in, 0) },
    plugin_hours: hours(list.filter(row => row.plugin).reduce((sum, row) => sum + row.minutes_in, 0)),
    types: Object.fromEntries(Object.entries(types).map(([type, minutes]) => [type, hours(minutes)])),
    positions: [...positions].sort((a, b) => b[1].minutes - a[1].minutes)
      .map(([callsign, position]) => ({ callsign, hours: hours(position.minutes), connections: position.connections })),
    longest: longest && { callsign: longest.callsign, cid: longest.cid, minutes: minutesOf(longest), logon_at: longest.logon_at },
    most_tags: mostTags && { callsign: mostTags.callsign, cid: mostTags.cid, tags: mostTags.tags_controlled, logon_at: mostTags.logon_at },
    peak_tags: peak && { callsign: peak.callsign, cid: peak.cid, tags: peak.peak_tags, logon_at: peak.logon_at }
  };
}

function connection(row: Row) {
  return {
    cid: row.cid, callsign: row.callsign, rating: row.rating, logon_at: row.logon_at, last_seen_at: row.last_seen_at,
    minutes: minutesOf(row), plugin: row.plugin, sectors: row.sectors, tags_controlled: row.tags_controlled,
    peak_tags: row.peak_tags, handoffs: { out: row.handoffs_out, in: row.handoffs_in }
  };
}

// One position, some position types or one controller: the figures, and for a position or a
// controller the connections themselves, newest first.
export async function filteredStats(divisionName: string, filter: Filter, period: Period) {
  const list = await rows(divisionName, filter, period);
  return {
    ...summary(list),
    ...(filter.kind === "callsign" || filter.kind === "cid"
      ? { sessions: list.slice(0, SESSION_LIMIT).map(connection) }
      : {})
  };
}

// Every controller who connected in the division in the period, most hours first.
export async function allControllers(divisionName: string, period: Period) {
  const list = await rows(divisionName, { kind: "all" }, period);
  const byCid = new Map<number, Row[]>();
  for (const row of list) byCid.set(row.cid, [...(byCid.get(row.cid) ?? []), row]);
  const controllers = [...byCid].map(([cid, own]) => {
    const figures = summary(own);
    return {
      cid,
      hours: figures.hours,
      connections: figures.connections,
      tags_controlled: figures.tags_controlled,
      types: figures.types,
      top_position: figures.positions[0]?.callsign ?? null,
      rating: own[0]!.rating,
      last_seen_at: own.reduce((latest, row) => row.last_seen_at > latest ? row.last_seen_at : latest, own[0]!.last_seen_at)
    };
  }).sort((a, b) => b.hours - a.hours || a.cid - b.cid);
  return { ...summary(list), all_controllers: controllers };
}
