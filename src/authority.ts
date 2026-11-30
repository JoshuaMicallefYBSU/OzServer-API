// Who held each flight until a moment ago.
//
// A controller's last update for a tag that has just left them arrives after the change: their
// client still shows them tracking it as they accept a sector request, or sent its handover as the
// other accepted. It is refused like any update from a controller without authority, but it is the
// ordinary tail of a handoff, and flights.ts logs it apart from the refusals worth looking at.
//
// In memory only: it decides how a refusal is logged, never whether one is made.
const WINDOW_MS = 15_000;

const previous = new Map<string, { cid: number; at: number }>();

const keyOf = (server: string, callsign: string): string => `${server}|${callsign}`;

export function noteAuthorityLeft(server: string, callsign: string, cid: number): void {
  const now = Date.now();
  if (previous.size > 2000)
    for (const [key, entry] of previous) if (now - entry.at > WINDOW_MS) previous.delete(key);
  previous.set(keyOf(server, callsign), { cid, at: now });
}

export function hadAuthorityRecently(server: string, callsign: string, cid: number): boolean {
  const entry = previous.get(keyOf(server, callsign));
  return entry !== undefined && entry.cid === cid && Date.now() - entry.at <= WINDOW_MS;
}
