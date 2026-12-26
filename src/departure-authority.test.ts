import { describe, expect, it } from "vitest";
import { DepartureAuthorities, LINGER_MS, REPORT_WINDOW_MS, WATCH_MS, type SectorOwner } from "./departure-authority.js";

const APP: SectorOwner = { cid: 1, callsign: "SY_APP" };
const DEP: SectorOwner = { cid: 2, callsign: "SY_DEP" };
const TWR = 3;
const owners = new Map([["SAS", APP], ["SAN", APP], ["SDS", DEP], ["SDN", DEP]]);
const flight = (sector: string, source: "strip" | "rules" = "rules") => ({ callsign: "QFA1", sector, source });

describe("departure authority", () => {
  it("gives a departure to the owner of the sector its frequency is for", () => {
    const all = new DepartureAuthorities();
    all.report("live", DEP.cid, []);
    all.report("live", APP.cid, [flight("SDS")]);
    expect(all.settle("live", owners)).toEqual([{ callsign: "QFA1", sector: "SDS", controller_callsign: "SY_DEP" }]);
  });

  it("names nobody while the owner's own plugin is not calling", () => {
    const all = new DepartureAuthorities();
    all.report("live", APP.cid, [flight("SDS")]);
    expect(all.settle("live", owners)).toEqual([]);
  });

  it("stops naming an owner who has gone quiet", () => {
    const all = new DepartureAuthorities();
    all.report("live", DEP.cid, [], 0);
    all.report("live", APP.cid, [flight("SDS")], REPORT_WINDOW_MS);
    expect(all.settle("live", owners, REPORT_WINDOW_MS)).toHaveLength(1);
    expect(all.settle("live", owners, REPORT_WINDOW_MS + 1)).toEqual([]);
  });

  it("puts a frequency set on the strip before any number of autofill rules", () => {
    const all = new DepartureAuthorities();
    all.report("live", APP.cid, [flight("SAS")]);
    all.report("live", DEP.cid, [flight("SAS")]);
    all.report("live", TWR, [flight("SDS", "strip")]);
    expect(all.settle("live", owners)[0]?.sector).toBe("SDS");
  });

  it("does not alternate between two equally backed sectors", () => {
    const all = new DepartureAuthorities();
    all.report("live", APP.cid, []);
    all.report("live", DEP.cid, [flight("SDS")]);
    expect(all.settle("live", owners)[0]?.sector).toBe("SDS");
    all.report("live", APP.cid, [flight("SAS")]);
    expect(all.settle("live", owners)[0]?.sector).toBe("SDS");
  });

  it("follows the sector to its new owner, and ignores one nobody holds", () => {
    const all = new DepartureAuthorities();
    all.report("live", APP.cid, [flight("SDS")]);
    expect(all.settle("live", new Map([["SDS", APP]]))[0]?.controller_callsign).toBe("SY_APP");
    expect(all.settle("live", new Map())).toEqual([]);
  });

  it("keeps an answer through the moment of take-off, then drops it, and keeps servers apart", () => {
    const all = new DepartureAuthorities();
    all.report("live", DEP.cid, [flight("SDS")], 0);
    expect(all.settle("sb1", owners, 0)).toEqual([]);
    expect(all.settle("live", owners, 0)).toHaveLength(1);
    all.report("live", DEP.cid, [], LINGER_MS);
    expect(all.settle("live", owners, LINGER_MS)).toHaveLength(1);
    expect(all.settle("live", new Map(), LINGER_MS)).toEqual([]);
    const again = new DepartureAuthorities();
    again.report("live", DEP.cid, [flight("SDS")], 0);
    again.settle("live", owners, 0);
    again.report("live", DEP.cid, [], LINGER_MS + 1);
    expect(again.settle("live", owners, LINGER_MS + 1)).toEqual([]);
  });

  describe("the log", () => {
    const actions = (all: DepartureAuthorities) => all.takeEvents("live").map(event => event.context);

    it("says once who a flight goes to, and again when that changes, with how long the sector had been held", () => {
      const all = new DepartureAuthorities();
      all.report("live", APP.cid, [flight("SDS")], 0);
      all.report("live", DEP.cid, [], 0);
      all.settle("live", owners, 0);
      all.settle("live", owners, 5_000);
      expect(actions(all)).toMatchObject([{ action: "departure_settled", controller: "SY_DEP", previous: null }]);
      all.settle("live", new Map([["SDS", { ...APP, held_seconds: 8 }]]), 20_000);
      expect(actions(all)).toMatchObject([{ action: "departure_settled", controller: "SY_APP", sector_held_seconds: 8,
        previous: { controller: "SY_DEP", for_seconds: 20 } }]);
    });

    it("says why a flight is left to vatSys, and who got it", () => {
      const all = new DepartureAuthorities();
      all.report("live", APP.cid, [flight("SDS")], 0);
      all.settle("live", owners, 0);
      expect(actions(all)).toMatchObject([{ action: "departure_left", reason: "not_taking_part", controller: "SY_DEP" }]);
      all.observe("live", "QFA1", true, "SY_APP", 30_000);
      expect(actions(all)).toMatchObject([{ action: "departure_outcome", result: "left", tracked_by: "SY_APP", as_meant: false }]);
      all.report("live", APP.cid, [{ ...flight("SDN"), callsign: "QFA2" }], 40_000);
      all.settle("live", new Map(), 40_000);
      expect(actions(all)).toMatchObject([{ action: "departure_left", reason: "sector_not_held", fdr_callsign: "QFA2" }]);
    });

    it("says who took a departure and how long they took, once", () => {
      const all = new DepartureAuthorities();
      all.report("live", DEP.cid, [flight("SDS"), { ...flight("SDS"), callsign: "QFA2" }], 0);
      all.settle("live", owners, 0);
      all.takeEvents("live");
      all.observe("live", "QFA1", false, "SY_TWR", 50_000);
      all.observe("live", "QFA1", true, null, 60_000);
      expect(actions(all)).toEqual([]);
      all.observe("live", "QFA1", true, "SY_DEP", 72_000);
      all.observe("live", "QFA1", true, "ML-GUN_CTR", 90_000);
      all.observe("live", "QFA2", true, "SY_APP", 90_000);
      expect(actions(all)).toMatchObject([
        { result: "as_settled", tracked_by: "SY_DEP", taken_after_seconds: 12, decided_before_departure_seconds: 60, as_meant: true },
        { result: "elsewhere", tracked_by: "SY_APP", taken_after_seconds: 0, as_meant: false }]);
    });

    it("says when nobody took a departure, and nothing of a flight that never left", () => {
      const all = new DepartureAuthorities();
      all.report("live", DEP.cid, [flight("SDS"), { ...flight("SDS"), callsign: "QFA2" }], 0);
      all.settle("live", owners, 0);
      all.takeEvents("live");
      all.observe("live", "QFA1", true, null, 10_000);
      all.settle("live", owners, WATCH_MS + 1);
      expect(actions(all)).toMatchObject([{ result: "nobody", fdr_callsign: "QFA1", taken_after_seconds: null }]);
    });
  });
});
