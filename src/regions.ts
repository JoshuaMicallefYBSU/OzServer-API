// The airspace regions OzServer covers, each a banner the map groups sectors, aircraft and ATIS
// under (sectors.region / positions.region - see migrations/015_regions.sql):
//
//   australia - the vatSys Australia and Pacific datasets
//   mexico    - the VATMEX MMFR sector (vatmex/vatmex-mmfr-sector)
//   new-zealand - the vatSys New Zealand and combined oceanic datasets (vatSys/new-zealand-dataset,
//                 vatSys/combined-oceanic-dataset)
//
// Which dataset fills which region is decided in commands/sync-dataset.ts. Served at /regions so the
// map builds its toggles from this list rather than keeping its own copy.
export const REGIONS = [
  { value: "australia", label: "Australia" },
  { value: "mexico", label: "Mexico" },
  { value: "new-zealand", label: "New Zealand" }
] as const;

export type Region = typeof REGIONS[number]["value"];

// The VATSIM division (my.vatsim.net's organisers[].division) whose events are each region's: what
// records.ts reads events for, and how an event is placed in a region. VATSIM's own codes, not the
// stats codes the console sets (routes/divisions.ts).
export const EVENT_DIVISIONS: Record<Region, string> = { australia: "PAC", mexico: "MCO", "new-zealand": "NZ" };

// The regions of an event, from the divisions that organised it.
export function eventRegions(organisers: unknown): Region[] {
  const divisions = new Set((Array.isArray(organisers) ? organisers : [])
    .map(o => String((o as { division?: unknown })?.division ?? "").toUpperCase()));
  return REGIONS.map(region => region.value).filter(region => divisions.has(EVENT_DIVISIONS[region]));
}
