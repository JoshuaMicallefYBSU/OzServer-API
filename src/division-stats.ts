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

// The week's roundup the OzSystems bot sends (its discord:atc-roundup): the division's coverage over
// the period, and its top controllers, connections and positions. Minutes are those inside the
// period, except a connection's own, which is its whole length: those that began in the period are
// the ones ranked. A connection is a record when longer than every one the division had before the
// period, there being any. Names are VATSIM's (controller_names), where it gave one.
export async function roundup(divisionName: string, period: Period, limit = 10) {
  const list = (await rows(divisionName, { kind: "all" }, period)).filter(row => row.minutes_in > 0);
  const names = list.length === 0 ? new Map<number, string>() : new Map((await pool.query<{ cid: number; name: string }>(
    "SELECT cid,name FROM controller_names WHERE cid = ANY($1::int[])", [[...new Set(list.map(row => row.cid))]])).rows.map(row => [row.cid, row.name]));
  const before = (await pool.query<{ minutes: number | null }>(
    `SELECT max(EXTRACT(EPOCH FROM (last_seen_at - logon_at)) / 60)::float AS minutes
       FROM controller_sessions WHERE division=$1 AND logon_at < $2`, [divisionName, period.from])).rows[0]?.minutes ?? null;
  const round = (minutes: number) => Math.round(minutes);
  const total = list.reduce((sum, row) => sum + row.minutes_in, 0);

  const grouped = <K>(key: (row: Row) => K) => {
    const groups = new Map<K, { sessions: number; minutes: number }>();
    for (const row of list) {
      const group = groups.get(key(row)) ?? { sessions: 0, minutes: 0 };
      group.sessions++;
      group.minutes += row.minutes_in;
      groups.set(key(row), group);
    }
    return [...groups].sort((a, b) => b[1].minutes - a[1].minutes).slice(0, limit);
  };

  return {
    total: {
      minutes: round(total), sessions: list.length, controllers: new Set(list.map(row => row.cid)).size,
      average_minutes: list.length ? round(total / list.length) : 0
    },
    top_controllers: grouped(row => row.cid).map(([cid, group]) =>
      ({ cid, name: names.get(cid) ?? null, sessions: group.sessions, minutes: round(group.minutes) })),
    top_sessions: list.filter(row => row.logon_at >= period.from)
      .sort((a, b) => minutesOf(b) - minutesOf(a)).slice(0, limit).map(row => ({
        cid: row.cid, name: names.get(row.cid) ?? null, callsign: row.callsign, minutes: minutesOf(row), logon_at: row.logon_at,
        record: before !== null && minutesOf(row) > before
      })),
    top_positions: grouped(row => row.callsign.toUpperCase()).map(([callsign, group]) =>
      ({ callsign, sessions: group.sessions, minutes: round(group.minutes) })),
    previous_record_minutes: before === null ? null : round(before),
    // Hours by kind of position, as the homepage groups them.
    types: Object.fromEntries(["ADC", "TCU", "ENR"].map(type => [type, round(list
      .filter(row => TYPE_GROUP[facilityType(row.callsign)] === type).reduce((sum, row) => sum + row.minutes_in, 0))])),
    // Tags controlled over a whole connection (each held a minute or more, counted once), and the
    // most held at one time: the connection with the most of each.
    most_tags: highlight(list, row => row.tags_controlled, names),
    peak_tags: highlight(list, row => row.peak_tags, names),
    busiest_day: busiestDay(list, period),
    peak_online: peakOnline(list, period)
  };
}

// The most controllers connected at once in the period, and when that was first reached: each
// connection's start and end, in order, ends first where they meet, counting each CID once.
function peakOnline(list: Row[], period: Period) {
  const changes = list.flatMap(row => [
    { at: Math.max(row.logon_at.getTime(), period.from.getTime()), cid: row.cid, delta: 1 },
    { at: Math.min(row.last_seen_at.getTime(), period.to.getTime()), cid: row.cid, delta: -1 }
  ]).sort((a, b) => a.at - b.at || a.delta - b.delta);
  const open = new Map<number, number>();
  let best: { count: number; at: Date } | null = null;
  for (const change of changes) {
    const count = (open.get(change.cid) ?? 0) + change.delta;
    if (count > 0) open.set(change.cid, count); else open.delete(change.cid);
    if (change.delta > 0 && open.size > (best?.count ?? 0)) best = { count: open.size, at: new Date(change.at) };
  }
  return best;
}

function highlight(list: Row[], score: (row: Row) => number, names: Map<number, string>) {
  const top = list.reduce<Row | null>((best, row) => score(row) > (best ? score(best) : 0) ? row : best, null);
  return top && { cid: top.cid, name: names.get(top.cid) ?? null, callsign: top.callsign, count: score(top), logon_at: top.logon_at };
}

// The Sydney day with the most hours controlled in the period: its date (YYYY-MM-DD) and minutes.
// Each connection is split across days in quarter hours, which is close enough for a roundup.
const SYDNEY_DAY = new Intl.DateTimeFormat("en-CA", { timeZone: "Australia/Sydney", year: "numeric", month: "2-digit", day: "2-digit" });
function busiestDay(list: Row[], period: Period) {
  const STEP = 15 * 60_000;
  const days = new Map<string, number>();
  for (const row of list) {
    const end = Math.min(row.last_seen_at.getTime(), period.to.getTime());
    for (let at = Math.max(row.logon_at.getTime(), period.from.getTime()); at < end; at += STEP) {
      const day = SYDNEY_DAY.format(at);
      days.set(day, (days.get(day) ?? 0) + Math.min(STEP, end - at) / 60_000);
    }
  }
  const best = [...days].sort((a, b) => b[1] - a[1])[0];
  return best ? { date: best[0], minutes: Math.round(best[1]) } : null;
}
