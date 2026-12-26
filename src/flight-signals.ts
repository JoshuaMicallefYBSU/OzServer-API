import type { Server } from "./auth.js";
import { publish, type OzEvent } from "./events.js";
import { sharedFlightLists, STATE_VIEW_OMITS } from "./flight-list.js";

// Decides which flight updates are worth telling every client about.
//
// Each plugin sends its flights every five seconds, and nearly all of that is aircraft having moved.
// Announced like any other change, it had every plugin reading the whole list again every three
// seconds for labels that had not changed. So:
//
// - "fdr": something a controller would notice changed - who has a flight, its state, its label.
// - "positions": aircraft moved, or a flight plan changed. Only the map asks for these (events.ts).

// What changes as an aircraft flies, besides what the plugins' list leaves out altogether.
const MOVES = new Set([...STATE_VIEW_OMITS, "lat", "lon", "ground_speed"]);

// Whether a push changes anything the plugins' list is read for. Null and absent read the same.
export function changesLabel(pushed: Record<string, unknown>, stored: Record<string, unknown>): boolean {
  return Object.keys(pushed).some(key => !MOVES.has(key)
    && JSON.stringify(pushed[key] ?? null) !== JSON.stringify(stored[key] ?? null));
}

// A plugin ignores a signal within three seconds of its last read (LabelStateMirror.MinInterval), so
// they are sent further apart than that: the first at once, and any after it together at the end of
// the gap.
export const FDR_GAP_MS = 3_200;
// Often enough for the map, which itself reads at most every five seconds.
export const POSITIONS_GAP_MS = 1_000;

export class SpacedSignal {
  private readonly sentAt = new Map<Server, number>();
  private readonly waiting = new Map<Server, NodeJS.Timeout>();

  constructor(private readonly gapMs: number, private readonly send: (server: Server) => void) {}

  raise(server: Server): void {
    if (this.waiting.has(server)) return;
    const wait = (this.sentAt.get(server) ?? -Infinity) + this.gapMs - Date.now();
    if (wait <= 0) return this.fire(server);
    const timer = setTimeout(() => {
      this.waiting.delete(server);
      this.fire(server);
    }, wait);
    timer.unref();
    this.waiting.set(server, timer);
  }

  private fire(server: Server): void {
    this.sentAt.set(server, Date.now());
    this.send(server);
  }
}

// Plugins before v0.4.4 forget a signal they ignored, which used not to matter: the next came within
// the second. Now it might not come for a while, and a label would wait for their 15 second fallback
// read. So the last signal of a run is repeated once, to those clients only (events.ts).
// Just after the gap, so that a signal due at its end takes the repeat's place.
const REPEAT_AFTER_MS = FDR_GAP_MS + 300;
const repeats = new Map<Server, NodeJS.Timeout>();

export function flightSignals(send: (event: OzEvent) => void) {
  const fdr = new SpacedSignal(FDR_GAP_MS, server => {
    send({ type: "fdr", server });
    clearTimeout(repeats.get(server));
    const timer = setTimeout(() => send({ type: "fdr", server, repeat: true }), REPEAT_AFTER_MS);
    timer.unref();
    repeats.set(server, timer);
  });
  const positions = new SpacedSignal(POSITIONS_GAP_MS, server => send({ type: "positions", server }));
  return {
    // After the change is committed: the next list is built from it.
    changed(server: Server): void {
      sharedFlightLists.drop(server);
      fdr.raise(server);
    },
    moved(server: Server): void {
      positions.raise(server);
    }
  };
}

const signals = flightSignals(event => void publish(event));
export const flightsChanged = signals.changed;
export const flightsMoved = signals.moved;
