import { describe, expect, it, vi } from "vitest";

vi.mock("./db.js", () => ({ pool: {} }));
const { acceptsBrotli, compactBoundary } = await import("./sector-shapes.js");

describe("compactBoundary", () => {
  it("keeps four decimals, and drops a corner that lands on the one before", () => {
    expect(compactBoundary([[
      { lat: -19.577503123456, lon: -175.14859 }, { lat: -19.57750399, lon: -175.148591 }, { lat: -20, lon: 179.99999 }, { lat: -21, lon: 170 }
    ]])).toEqual([[{ lat: -19.5775, lon: -175.1486 }, { lat: -20, lon: 180 }, { lat: -21, lon: 170 }]]);
  });

  it("leaves an outline too small to survive as it was", () => {
    const tiny = [{ lat: 1.00001, lon: 1.00001 }, { lat: 1.00002, lon: 1.00001 }, { lat: 1.00001, lon: 1.00002 }];
    expect(compactBoundary([tiny])).toEqual([tiny]);
  });

  it("reads a missing boundary as none", () => {
    expect(compactBoundary(null)).toEqual([]);
  });
});

describe("acceptsBrotli", () => {
  it.each([["gzip, deflate, br, zstd", true], ["br;q=0.5", true], ["gzip, br;q=0", false], ["gzip", false], [undefined, false]])(
    "%s: %s", (header, expected) => expect(acceptsBrotli(header)).toBe(expected));
});
