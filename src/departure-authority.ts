// Who works each departure next, settled before it takes off.
//
// vatSys gives a departure to whoever has its controlling sector on their own client at the moment
// it lifts off, and picks that sector beforehand from fixed rules that know nothing of who is
// extended where. So each plugin reports the sector a preactive or coordinated departure ought to go
// to - from the departure frequency on its OzStrips strip, or the aerodrome's autofill rules - and
// this settles on one sector per flight. Every plugin then writes that sector to its own copy of the
// flight plan, and only the right controller is offered the flight.
//
// A flight is named only when the sector's owner has called POST /fdr/departures themselves in the
// last few seconds. A controller on an older plugin, or none, does not set the sector on their own
// client: if the others were told to, nobody would be offered the flight. Those departures are left
// as vatSys has them.
//
// In memory only: every plugin reports again within seconds of a restart.

export type DepartureReport = { callsign: string; sector: string; source: "strip" | "rules" };
export type DepartureAuthority = { callsign: string; sector: string; controller_callsign: string };
// held_seconds: how long they have held the sector, for the log.
export type SectorOwner = { cid: number; callsign: string; held_seconds?: number };

// Plugins report every 10 seconds: two may be missed.
export const REPORT_WINDOW_MS = 35_000;

// An answer outlives the last report of its flight by this long. The plugins stop reporting a flight
// they see airborne, a moment before vatSys gives it a departure time.
export const LINGER_MS = 30_000;

// How long after its last report a flight is watched for who ends up with it. vatSys offers a
// departure for two minutes.
export const WATCH_MS = 10 * 60_000;

// For the diagnostic log, category "Departure": what was decided, and what came of it.
//
//   departure_settled   who a flight goes to, or has changed to. sector_held_seconds is how long the
//                       new controller had held the sector by then: after a sector changes hands, how
//                       long OzServer took to notice.
//   departure_left      nobody could be named: sector_not_held, or not_taking_part (its owner's plugin
//                       does not call). vatSys's own choice stands.
//   departure_outcome   who had it once airborne, and how long after. result: as_settled, elsewhere,
//                       left (never settled) or nobody.
export type DepartureEvent = { message: string; context: Record<string, unknown> & { action: string } };

type Client = { at: number; reports: Map<string, DepartureReport> };
type Settled = { sector: string; controller: string; votedAt: number };
type Watched = {
  sector: string; controller: string | null; settled: boolean; since: number; seenAt: number;
  source: "strip" | "rules"; changes: number; departedAt: number | null;
};
type State = { clients: Map<number, Client>; settled: Map<string, Settled>; watched: Map<string, Watched>; events: DepartureEvent[] };

const seconds = (ms: number) => Math.round(ms / 1000);

export class DepartureAuthorities {
  private readonly servers = new Map<string, State>();

  private of(server: string): State {
    let state = this.servers.get(server);
    if (!state) this.servers.set(server, state = { clients: new Map(), settled: new Map(), watched: new Map(), events: [] });
    return state;
  }

  // Replaces everything this controller last reported.
  report(server: string, cid: number, reports: DepartureReport[], now = Date.now()): void {
    this.of(server).clients.set(cid, { at: now, reports: new Map(reports.map(report => [report.callsign, report])) });
  }

  // The sectors whose owners settle needs.
  sectors(server: string, now = Date.now()): string[] {
    const names = new Set<string>();
    for (const client of this.present(server, now))
      for (const report of client.reports.values()) names.add(report.sector);
    for (const { sector } of this.of(server).settled.values()) names.add(sector);
    return [...names];
  }

  // One sector per flight. A frequency set on a strip was put there for this flight, so it counts
  // before the rules; then the sector most plugins name; then the one settled on last time, so two
  // equally backed ones do not alternate; then by name.
  settle(server: string, owners: Map<string, SectorOwner>, now = Date.now()): DepartureAuthority[] {
    const state = this.of(server);
    const votes = new Map<string, Map<string, { strip: number; rules: number }>>();
    for (const client of this.present(server, now)) {
      for (const { callsign, sector, source } of client.reports.values()) {
        let flight = votes.get(callsign);
        if (!flight) votes.set(callsign, flight = new Map());
        const count = flight.get(sector) ?? { strip: 0, rules: 0 };
        count[source]++;
        flight.set(sector, count);
      }
    }

    const takesPart = (sector: string) => {
      const owner = owners.get(sector);
      return owner !== undefined && state.clients.has(owner.cid);
    };
    const settled = new Map<string, Settled>();
    for (const [callsign, sectors] of votes) {
      const last = state.settled.get(callsign)?.sector;
      const ranked = [...sectors].sort(([a, x], [b, y]) =>
        y.strip - x.strip || y.rules - x.rules
        || Number(b === last) - Number(a === last) || (a < b ? -1 : 1));
      const best = ranked.find(([sector]) => takesPart(sector));
      const [sector, count] = best ?? ranked[0]!;
      const owner = owners.get(sector);
      if (best) settled.set(callsign, { sector, controller: owner!.callsign, votedAt: now });
      this.watch(state, callsign, sector, owner, best !== undefined, count, now);
    }
    for (const [callsign, last] of state.settled) {
      if (votes.has(callsign) || now - last.votedAt > LINGER_MS || !takesPart(last.sector)) continue;
      settled.set(callsign, { ...last, controller: owners.get(last.sector)!.callsign });
    }
    state.settled = settled;
    this.expire(state, now);
    return [...settled].sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([callsign, { sector, controller }]) => ({ callsign, sector, controller_callsign: controller }));
  }

  // A flight record as it is stored: whether it has departed, and who tracks it. The first controller
  // seen with it after take-off is what came of the decision.
  observe(server: string, callsign: string, departed: boolean, trackedBy: string | null, now = Date.now()): void {
    const state = this.servers.get(server);
    const flight = state?.watched.get(callsign);
    if (!state || !flight || !departed) return;
    flight.departedAt ??= now;
    if (!trackedBy) return;
    const result = !flight.settled ? "left" : trackedBy === flight.controller ? "as_settled" : "elsewhere";
    this.conclude(state, callsign, flight, result, trackedBy, now);
  }

  // What has happened since this was last asked.
  takeEvents(server: string): DepartureEvent[] {
    return this.servers.get(server)?.events.splice(0) ?? [];
  }

  private watch(state: State, callsign: string, sector: string, owner: SectorOwner | undefined, settled: boolean,
    votes: { strip: number; rules: number }, now: number): void {
    const before = state.watched.get(callsign);
    const controller = owner?.callsign ?? null;
    const source = votes.strip > 0 ? "strip" : "rules";
    if (before && before.sector === sector && before.controller === controller && before.settled === settled) {
      before.seenAt = now;
      before.source = source;
      return;
    }
    // Already airborne: a late report changes nothing vatSys has not acted on.
    if (before?.departedAt) return;

    state.watched.set(callsign, {
      sector, controller, settled, source, since: now, seenAt: now, changes: before ? before.changes + 1 : 0, departedAt: null
    });
    const context = {
      fdr_callsign: callsign, sector, controller, source, votes,
      previous: before ? { sector: before.sector, controller: before.controller, settled: before.settled, for_seconds: seconds(now - before.since) } : null
    };
    if (settled) {
      state.events.push({
        message: before?.settled ? `${callsign} now goes to ${controller} (${sector}), not ${before.controller} (${before.sector})`
          : `${callsign} goes to ${controller} (${sector}) when it departs`,
        context: {
          action: "departure_settled", ...context,
          ...(before && before.controller !== controller && owner?.held_seconds !== undefined ? { sector_held_seconds: owner.held_seconds } : {})
        }
      });
    } else {
      const reason = owner ? "not_taking_part" : "sector_not_held";
      state.events.push({
        message: `${callsign} is left to vatSys: ${owner ? `${controller}, who has ${sector}, is not on a plugin that takes part` : `nobody holds ${sector} on OzServer`}`,
        context: { action: "departure_left", reason, ...context }
      });
    }
  }

  private conclude(state: State, callsign: string, flight: Watched, result: string, trackedBy: string | null, now: number): void {
    state.watched.delete(callsign);
    const after = seconds(now - flight.departedAt!);
    const wanted = `${flight.controller ?? "nobody"} (${flight.sector})`;
    const message = result === "nobody" ? `${callsign} departed and nobody took it; it was ${flight.settled ? "settled" : "meant"} for ${wanted}`
      : result === "as_settled" ? `${callsign} went to ${trackedBy} as settled, ${after}s after departing`
      : result === "elsewhere" ? `${callsign} went to ${trackedBy}, not ${wanted}, ${after}s after departing`
      : `${callsign} went to ${trackedBy}, ${after}s after departing, left to vatSys; meant for ${wanted}`;
    state.events.push({
      message,
      context: {
        action: "departure_outcome", result, fdr_callsign: callsign, sector: flight.sector, controller: flight.controller,
        tracked_by: trackedBy, as_meant: trackedBy !== null && trackedBy === flight.controller, source: flight.source,
        // To the nearest few seconds: the plugins send flights every 5.
        taken_after_seconds: trackedBy === null ? null : after,
        // A decision made just before take-off is one the 10-second interval could have missed.
        decided_before_departure_seconds: seconds(flight.departedAt! - flight.since),
        changes: flight.changes
      }
    });
  }

  private expire(state: State, now: number): void {
    for (const [callsign, flight] of state.watched) {
      if (now - flight.seenAt <= WATCH_MS) continue;
      if (flight.departedAt) this.conclude(state, callsign, flight, "nobody", null, now);
      else state.watched.delete(callsign);
    }
  }

  // The clients still reporting; the rest are forgotten.
  private present(server: string, now: number): Client[] {
    const { clients } = this.of(server);
    for (const [cid, client] of clients) if (now - client.at > REPORT_WINDOW_MS) clients.delete(cid);
    return [...clients.values()];
  }
}

export const departureAuthorities = new DepartureAuthorities();
