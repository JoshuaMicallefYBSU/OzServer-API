import { beforeAll, describe, expect, it } from "vitest";

let records: typeof import("./records.js");
let routes: typeof import("./routes/records.js");
beforeAll(async () => {
  process.env.DATABASE_URL ??= "postgres://unused";
  records = await import("./records.js");
  routes = await import("./routes/records.js");
});

const event = (extra: Record<string, unknown> = {}) => ({
  id: 1, type: "Event", name: "Milk Run", link: "https://my.vatsim.net/e", banner: "javascript:alert(1)",
  start_time: "2026-11-30T07:00:00.000000Z", end_time: "2026-11-30T11:00:00.000000Z",
  airports: [{ icao: "yssy" }, { icao: "YBCG" }],
  organisers: [{ region: "APAC", division: "PAC", subdivision: null, organised_by_vatsim: false }], ...extra
});

describe("parseVatsimEvents", () => {
  it("keeps the division's events, with web links only", () => {
    const [parsed] = records.parseVatsimEvents({ data: [event()] }, "PAC");
    expect(parsed).toMatchObject({ id: 1, name: "Milk Run", airports: ["YSSY", "YBCG"], link: "https://my.vatsim.net/e", banner: null });
    expect(parsed!.start_time.toISOString()).toBe("2026-11-30T07:00:00.000Z");
  });
  it("keeps an event shared with another division, and drops others, exams and bad entries", () => {
    const shared = event({ id: 2, organisers: [{ division: "NZ" }, { division: "PAC" }] });
    const parsed = records.parseVatsimEvents({ data: [shared, event({ id: 3, organisers: [{ division: "NZ" }] }),
      event({ id: 4, type: "Controller Examination" }), event({ id: 5, end_time: "soon" }), { id: "x" }, null] }, "PAC");
    expect(parsed.map(e => e.id)).toEqual([2]);
  });
  it("answers nothing for an answer that is not a list", () => {
    expect(records.parseVatsimEvents({ error: "down" }, "PAC")).toEqual([]);
    expect(records.parseVatsimEvents(null, "PAC")).toEqual([]);
  });
});

describe("eventSlugs", () => {
  it("names an event by its UTC date and name, and numbers a second of the same name that day", () => {
    const at = (iso: string) => new Date(iso);
    expect([...records.eventSlugs([
      { id: 7, name: "Spilled Milk Run Monday", start_time: at("2026-11-30T09:00:00Z") },
      { id: 5, name: "Spilled Milk Run Monday", start_time: at("2026-11-30T07:00:00Z") },
      { id: 8, name: "Captain's  Caf\u00e9: NZ/AU!", start_time: at("2026-12-05T23:00:00Z") },
      { id: 9, name: "\u2708", start_time: at("2027-01-01T00:00:00Z") }
    ])].sort((a, b) => a[0] - b[0])).toEqual([
      [5, "30nov26-spilled-milk-run-monday"], [7, "30nov26-spilled-milk-run-monday-2"],
      [8, "05dec26-captains-cafe-nz-au"], [9, "01jan27-event"]
    ]);
  });
});

describe("compactAircraft", () => {
  const flight = { callsign: "QFA1", lat: -33, lon: 151, altitude: 35000, remarks: "/V/", cfl_upper: 35000, last_seen_at: "a", eta: "b" };
  const route = { callsign: "QFA1", route_next_index: 1, route_points: [{ n: "A", lat: 1, lon: 2, ato: "x" }, { n: "B", lat: 3, lon: 4, est: "y", hold: 60 }] };
  it("stores a flight's details once however it moves, and its route once whatever its times", () => {
    const first = records.compactAircraft([flight], [route]);
    const second = records.compactAircraft([{ ...flight, lat: -34, altitude: 34000, last_seen_at: "c", eta: "d" }],
      [{ ...route, route_points: [{ n: "A", lat: 1, lon: 2, ato: "x" }, { n: "B", lat: 3, lon: 4, ato: "z" }] }]);
    expect(second.blobs.map(b => b.hash)).toEqual(first.blobs.map(b => b.hash));
    expect(second.rows[0]!.slice(0, 4)).toEqual(["QFA1", -34, 151, 34000]);
  });
  it("keeps every other field, and stores details again when one changes", () => {
    const first = records.compactAircraft([flight], [route]);
    expect(first.blobs[0]!.data).toMatchObject({ remarks: "/V/", cfl_upper: 35000 });
    const second = records.compactAircraft([{ ...flight, cfl_upper: 24000 }], [route]);
    expect(second.blobs[0]!.hash).not.toBe(first.blobs[0]!.hash);
  });
});

describe("publicRecord", () => {
  it("leaves out what is withheld, at any depth", () => {
    expect(routes.publicRecord({ callsign: "A", remarks: "x", list: [{ cid: 1, real_name: "J", sectors: ["ARL"] }] }))
      .toEqual({ callsign: "A", list: [{ sectors: ["ARL"] }] });
  });
});
