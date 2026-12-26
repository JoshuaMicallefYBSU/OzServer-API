import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { OzEvent } from "./events.js";

// Nothing here touches the database: the pool only connects when it is first asked something.
process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:1/unused";

let signals: typeof import("./flight-signals.js");
let lists: typeof import("./flight-list.js");
let events: typeof import("./events.js");
beforeAll(async () => {
  signals = await import("./flight-signals.js");
  lists = await import("./flight-list.js");
  events = await import("./events.js");
});

describe("what is worth announcing", () => {
  const stored = { state: "STATE_CONTROLLED", lat: -33, lon: 151, ground_speed: 400, cfl_upper: 240, label_op_data: "", altitude: 200 };
  it("is not an aircraft having moved", () => {
    expect(signals.changesLabel({ ...stored, lat: -34, lon: 150, ground_speed: 410, altitude: 210, eta: "x", route_points: [] }, stored)).toBe(false);
  });
  it("is anything on the label", () => {
    expect(signals.changesLabel({ cfl_upper: 250 }, stored)).toBe(true);
    expect(signals.changesLabel({ cfl_upper: null }, stored)).toBe(true);
    expect(signals.changesLabel({ label_op_data: "H240" }, stored)).toBe(true);
    expect(signals.changesLabel({ on_ground: false }, stored)).toBe(true);
  });
  it("is not a null for something never stored", () => {
    expect(signals.changesLabel({ cfl_lower: null }, stored)).toBe(false);
  });
});

describe("the signals", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  const watch = () => {
    const start = Date.now();
    const sent: Array<[number, string, boolean]> = [];
    return { sent, ...signals.flightSignals((event: OzEvent) => sent.push([Date.now() - start, `${event.type} ${event.server}`, !!event.repeat])) };
  };

  it("go out at once, then together at the end of the gap, with one repeat at the end", () => {
    const { sent, changed } = watch();
    changed("live");
    vi.advanceTimersByTime(1000);
    changed("live");
    changed("live");
    vi.advanceTimersByTime(60_000);
    expect(sent).toEqual([[0, "fdr live", false], [3200, "fdr live", false], [6700, "fdr live", true]]);
  });

  it("are kept apart by server", () => {
    const { sent, changed } = watch();
    changed("live");
    changed("sb1");
    expect(sent.map(([, name]) => name)).toEqual(["fdr live", "fdr sb1"]);
  });

  it("say aircraft moved once a second at most, and never repeat it", () => {
    const { sent, moved } = watch();
    for (let i = 0; i < 20; i++) { moved("live"); vi.advanceTimersByTime(100); }
    vi.advanceTimersByTime(10_000);
    expect(sent).toEqual([[0, "positions live", false], [1000, "positions live", false], [2000, "positions live", false]]);
  });

  it("reach the clients they are for", () => {
    const wanted = (event: OzEvent) => ([null, "map", "plugin"] as const).filter(view => events.wants(view, event));
    expect(wanted({ type: "fdr", server: "live" })).toEqual([null, "map", "plugin"]);
    expect(wanted({ type: "fdr", server: "live", repeat: true })).toEqual([null]);
    expect(wanted({ type: "positions", server: "live" })).toEqual(["map"]);
  });
});

describe("the shared flight list", () => {
  const make = () => {
    let clock = 0, built = 0;
    const waiting: Array<() => void> = [];
    let hold = false, fail = false;
    const shared = new lists.SharedFlightLists(async () => {
      const mine = ++built;
      if (hold) await new Promise<void>(done => waiting.push(done));
      if (fail) throw new Error("no database");
      return [{ callsign: `BUILD${mine}` }];
    }, () => clock);
    return {
      shared, read: async (server: "live" | "sb1" = "live") => JSON.parse((await shared.get(server)).json.toString())[0].callsign as string,
      pass: (ms: number) => { clock += ms; }, setHold: (on: boolean) => { hold = on; }, setFail: (on: boolean) => { fail = on; },
      release: () => { for (const done of waiting.splice(0)) done(); }
    };
  };

  it("is built once for everybody, and again after a second", async () => {
    const t = make();
    expect(await Promise.all([t.read(), t.read(), t.read()])).toEqual(["BUILD1", "BUILD1", "BUILD1"]);
    t.pass(999);
    expect(await t.read()).toBe("BUILD1");
    t.pass(1);
    expect(await t.read()).toBe("BUILD2");
    expect(await t.read("sb1")).toBe("BUILD3");
  });

  it("is built again once a change is stored, even one stored while it was being built", async () => {
    const t = make();
    t.setHold(true);
    const early = t.read();
    t.shared.drop("live");
    const late = t.read();
    t.release();
    expect(await Promise.all([early, late])).toEqual(["BUILD1", "BUILD2"]);
    expect(await t.read()).toBe("BUILD2");
  });

  it("does not keep a failure", async () => {
    const t = make();
    t.setFail(true);
    await expect(t.read()).rejects.toThrow("no database");
    t.setFail(false);
    expect(await t.read()).toBe("BUILD2");
  });
});
