import type { FastifyInstance, FastifyRequest } from "fastify";
import { pool } from "./db.js";

// Counts what each endpoint is asked and how much data it moves, for the website's /console
// (Traffic, routes/traffic.ts). Held in memory and added to api_traffic every minute
// (migrations/026_api_traffic.sql).
//
// Bodies only, and as they pass between this process and Caddy. The plugins' flight updates and flight
// list are compressed by then, for a plugin that does so; Caddy compresses other answers after they
// leave here, for a caller that asks it to, so less than this crosses the internet.

declare module "fastify" {
  interface FastifyInstance {
    // Every endpoint this app has, for traffic.test.ts to hold ENDPOINTS against.
    countedRoutes: ReadonlySet<string>;
  }
}

export type TrafficGroup = "map" | "to_plugin" | "from_plugin" | "other";

export const TRAFFIC_GROUPS: Array<{ id: TrafficGroup; label: string; description: string }> = [
  { id: "map", label: "Live map", description: "What the website's live map reads. Some of it is also read by the homepage and this console." },
  { id: "to_plugin", label: "Server to plugin", description: "What controllers' plugins download from OzServer." },
  { id: "from_plugin", label: "Plugin to server", description: "What controllers' plugins send to OzServer." },
  { id: "other", label: "Everything else", description: "The homepage, event records, this console, division stats and other sites." }
];

export type EndpointInfo = { group: TrafficGroup; label: string; description: string };

// The change signals have two kinds of listener on one address, told apart by eventStreamKey.
const EVENTS = "GET /api/v1/events";
const EVENTS_MAP = `${EVENTS} (website)`;
const EVENTS_PLUGIN = `${EVENTS} (plugin)`;
// Addresses this API does not have, all counted as one: they are whatever a stranger typed.
export const UNKNOWN = "unknown";

const map = (label: string, description: string): EndpointInfo => ({ group: "map", label, description });
const toPlugin = (label: string, description: string): EndpointInfo => ({ group: "to_plugin", label, description });
const fromPlugin = (label: string, description: string): EndpointInfo => ({ group: "from_plugin", label, description });
const other = (label: string, description: string): EndpointInfo => ({ group: "other", label, description });

// Every endpoint in plain words, as the console shows it. traffic.test.ts fails when a route is
// added without an entry here, or an entry outlives its route.
export const ENDPOINTS: Record<string, EndpointInfo> = {
  // The live map
  "GET /api/v1/map/aircraft": map("Aircraft on the map", "Every flight OzServer knows about: its position, height, speed, flight plan and who is controlling it. Each open map reads it every 5 seconds while aircraft are moving."),
  "GET /api/v1/map/routes": map("Flight routes", "The waypoints of every flight's route, for drawing its line on the map. Read every 30 seconds while routes are shown."),
  "GET /api/v1/map/ops": map("Who controls which sectors", "Every controller, the sectors they hold and the requests between them. Also read by this console."),
  "GET /api/v1/map/atis": map("ATIS on the map", "The current ATIS at each airport."),
  "GET /api/v1/map/controllers": map("Controllers on VATSIM", "Every controller connected to VATSIM in the regions covered, with or without the plugin. Also read by the homepage."),
  "GET /api/v1/map/sectors": map("Sectors being worked", "The sectors held now and by whom. Also read by the homepage."),
  "GET /api/v1/map/sector-shapes": map("Sector boundaries", "The outline of every sector. Read when a page opens, then kept by the browser."),
  "GET /api/v1/map/sector-regions": map("Which region each sector is in", "Sorts sectors into Australia, New Zealand and Mexico. Read by this console."),
  "GET /api/v1/servers": map("List of servers", "The names in the map's server menu: live VATSIM and the SweatBoxes."),
  "GET /api/v1/regions": map("List of regions", "The names on the map's and the records page's region buttons."),
  [EVENTS_MAP]: map("Change signals to the map", "A connection each open map keeps, on which OzServer says something has changed. A hit is one map connecting."),

  // Server to plugin
  "GET /api/v1/fdr/sync": toPlugin("All flights", "The list of every flight: who has it, its cleared level, label and position. Each plugin reads it when one of those changes and at least every 15 seconds, so labels match between controllers."),
  "GET /api/v1/fdr/:callsign": toPlugin("One flight in full", "Everything held about one flight, read when a controller takes over its tag."),
  "GET /api/v1/sectors/sync": toPlugin("Sector ownership", "Who holds each sector, and any requests waiting. Each plugin reads it every 3 seconds, which also shows OzServer the controller is still connected. When nothing has changed, the answer is empty."),
  "GET /api/v1/sectors/mine": toPlugin("The controller's own sectors", "The sectors the asking controller holds. Not used by the current plugin."),
  "GET /api/v1/sectors/controlled": toPlugin("Other controllers' sectors", "The sectors everybody else holds. Not used by the current plugin."),
  "GET /api/v1/sector-requests": toPlugin("Sector requests waiting", "Requests to or from the asking controller. Not used by the current plugin."),
  "GET /api/v1/arrivals/:ades": toPlugin("Arrival List", "The order of arrivals at one airport. Read every 3 seconds while a controller has that list open."),
  "GET /api/v1/atis/:icao": toPlugin("ATIS handover", "The ATIS a previous controller left at an airport, for the next one to carry on."),
  "GET /api/v1/messages": toPlugin("Developer messages", "Messages sent from this console that the controller has not seen yet. Checked every minute."),
  "GET /api/v1/plugin/release": toPlugin("Plugin update check", "The newest plugin version. Read by plugins as vatSys starts, and by the homepage and this console."),
  [EVENTS_PLUGIN]: toPlugin("Change signals to plugins", "A connection each plugin keeps, on which OzServer says something has changed. A hit is one plugin connecting."),

  // Plugin to server
  "POST /api/v1/fdr/batch": fromPlugin("Flight updates", "Positions, levels, labels and routes of the flights a controller is responsible for, sent together every 5 seconds."),
  "POST /api/v1/fdr/departures": fromPlugin("Next controller for departures", "Which controller each departure should go to as it takes off, so every plugin sets the same one beforehand. Sent every 10 seconds."),
  "POST /api/v1/fdr": fromPlugin("Single flight update", "One flight's details. Not used by the current plugin, which sends them together."),
  "POST /api/v1/fdr/:callsign/cancel": fromPlugin("Cancel a flight", "A controller cancelled a flight plan, so its record is deleted."),
  "POST /api/v1/network/controllers": fromPlugin("Controllers in view", "The other controllers a plugin can see, so sectors worked without the plugin are known. Sent every 15 seconds."),
  "POST /api/v1/client-logs": fromPlugin("Plugin activity log", "What each plugin did, for the activity feed in this console."),
  "POST /api/v1/tas": fromPlugin("TAS checks", "How well each tracked flight is keeping to its filed speed, for the TAS tab."),
  "POST /api/v1/atis": fromPlugin("ATIS for handover", "The ATIS a controller is running, kept for whoever takes over."),
  "PUT /api/v1/vatsim/atis/:icao": fromPlugin("Publish an ATIS", "The ATIS now being broadcast at an airport, for the map and other sites."),
  "POST /api/v1/arrivals/viewing": fromPlugin("Arrival Lists open", "Which Arrival Lists a controller has open. Sent every 10 seconds."),
  "POST /api/v1/arrivals/:ades/sequence": fromPlugin("Reorder an Arrival List", "A controller moved a flight to a new place in the arrival order."),
  "POST /api/v1/sectors/commit": fromPlugin("Apply sector changes", "Everything a controller changed in the Sectors window, sent as they press Apply."),
  "POST /api/v1/sectors/resume": fromPlugin("Take back sectors on reconnecting", "Returns a controller's sectors and flights after a dropped connection."),
  "POST /api/v1/sectors/release-all": fromPlugin("Release every sector", "A controller is disconnecting and gives up everything they hold."),
  "POST /api/v1/sectors/:name/claim": fromPlugin("Claim a sector", "A controller takes a sector, with those it covers."),
  "POST /api/v1/sectors/:name/release": fromPlugin("Release a sector", "A controller gives up a sector."),
  "POST /api/v1/sectors/:name/request": fromPlugin("Ask for a sector", "A controller asks another for a sector they hold."),
  "POST /api/v1/sector-requests/:id/accept": fromPlugin("Accept a sector request", "A controller hands over a sector they were asked for."),
  "POST /api/v1/sector-requests/accept-batch": fromPlugin("Accept several sector requests", "A controller hands over several sectors at once."),
  "POST /api/v1/sector-requests/:id/reject": fromPlugin("Refuse a sector request", "A controller keeps a sector they were asked for."),
  "POST /api/v1/sector-requests/reject-batch": fromPlugin("Refuse several sector requests", "A controller refuses several requests at once."),
  "POST /api/v1/sector-requests/:id/cancel": fromPlugin("Withdraw a sector request", "A controller no longer wants a sector they asked for."),
  "POST /api/v1/sector-requests/:id/acknowledge-rejection": fromPlugin("Refusal seen", "A controller has seen that their request was refused."),
  "POST /api/v1/messages/:id/read": fromPlugin("Message read", "A controller has read a developer message."),
  "POST /api/v1/messages/:id/reply": fromPlugin("Reply to a message", "A controller's answer to a developer message."),

  // Everything else
  "GET /health": other("Health check", "Asks whether the API and its database are working. Used when a new version goes live."),
  "GET /api/v1/events/status": other("Change signal listeners", "How many maps and plugins are listening for changes. Read by this console."),
  "GET /api/v1/afv/transceivers": other("Voice frequencies", "Which frequencies each VATSIM controller is using."),
  "GET /api/v1/map/traffic": other("Homepage: aircraft", "The aircraft drawn on the homepage."),
  "GET /api/v1/map/pilots": other("Homepage: pilots online", "The pilots flying in each region, for the homepage."),
  "GET /api/v1/map/controller-stats": other("Homepage: controller figures", "Hours and busiest positions for each region, for the homepage."),
  "GET /api/v1/vatsim/atis": other("Published ATIS, all airports", "Every ATIS published, for other sites and apps."),
  "GET /api/v1/vatsim/atis/:icao": other("Published ATIS, one airport", "One airport's published ATIS, for other sites and apps."),
  "GET /api/v1/records": other("List of recorded events", "The events on the website's Records page."),
  "GET /api/v1/records/:id": other("One recorded event", "An event's details, read when its replay is opened."),
  "GET /api/v1/records/:id/frames": other("Event replay", "The recorded positions played back on the map. Large while somebody is watching a replay."),
  "GET /api/v1/admin/records/:id/controllers": other("Controllers at an event", "Everyone who controlled during a recorded event."),
  "GET /api/v1/controller-sessions": other("A controller's own stats", "One controller's connections, for My Stats and the Discord bot."),
  "GET /stats": other("Division stats: list", "The divisions with public stats."),
  "GET /stats/:division": other("Division stats: overview", "One division's controlling figures."),
  "GET /stats/:division/callsign/:callsign": other("Division stats: one position", "One position's figures."),
  "GET /stats/:division/facility/:types": other("Division stats: position type", "Figures for tower, approach or enroute positions."),
  "GET /stats/:division/cid/:cid": other("Division stats: one controller", "One controller's figures. Needs the division's key."),
  "GET /stats/:division/all-controllers": other("Division stats: every controller", "Every controller's figures. Needs the division's key."),
  "GET /stats/:division/roundup": other("Division stats: weekly roundup", "The figures for the Discord bot's weekly message. Needs the division's key."),
  "GET /api/v1/client-logs": other("Console: activity feed", "The plugin activity log. Each open console reads it every 2 seconds."),
  "GET /api/v1/admin/clients": other("Console: connected controllers", "Who is running the plugin now."),
  "GET /api/v1/admin/messages": other("Console: messages sent", "Developer messages with who has read or answered them."),
  "POST /api/v1/admin/messages": other("Console: send a message", "Sends a developer message to controllers."),
  "POST /api/v1/admin/messages/:id/withdraw": other("Console: withdraw a message", "Stops a developer message being shown to anyone else."),
  "GET /api/v1/admin/tas": other("Console: TAS tab", "Every tracked flight's TAS check."),
  "GET /api/v1/admin/traffic": other("Console: Traffic tab", "These figures."),
  "GET /api/v1/admin/divisions": other("Console: Divisions tab", "Each division's code and keys."),
  "PUT /api/v1/admin/divisions/:region": other("Console: change a division's code", "Changes the address a division's stats are at."),
  "POST /api/v1/admin/divisions/:region/tokens": other("Console: make a division key", "Makes a key for a division to read its controllers' figures."),
  "DELETE /api/v1/admin/divisions/:region/tokens/:id": other("Console: revoke a division key", "Stops a division's key working."),
  [UNKNOWN]: other("Addresses that don't exist", "Requests for pages this API does not have, mostly automated scans of the internet.")
};

// One that is not described yet is still shown, under its address.
export function endpointInfo(endpoint: string): EndpointInfo {
  return ENDPOINTS[endpoint] ?? { group: "other", label: endpoint, description: "Not described yet." };
}

type Tally = { hits: number; bytesIn: number; bytesOut: number };
let pending = new Map<string, Tally>();

export function noteTraffic(endpoint: string, { hits = 0, bytesIn = 0, bytesOut = 0 }: Partial<Tally>): void {
  const tally = pending.get(endpoint);
  if (!tally) {
    pending.set(endpoint, { hits, bytesIn, bytesOut });
    return;
  }
  tally.hits += hits;
  tally.bytesIn += bytesIn;
  tally.bytesOut += bytesOut;
}

// A browser names the site it is on when it opens the stream; the plugin sends no Origin.
export function eventStreamKey(request: FastifyRequest): string {
  return request.headers.origin ? EVENTS_MAP : EVENTS_PLUGIN;
}

function length(value: unknown): number {
  const bytes = Number(value);
  return Number.isSafeInteger(bytes) && bytes > 0 ? bytes : 0;
}

// Must run before any route is registered: a hook applies only to routes added after it.
export function countTraffic(app: FastifyInstance, bodyLimit: number): void {
  const routes = new Set<string>();
  app.decorate("countedRoutes", routes);
  app.addHook("onRoute", route => {
    for (const method of [route.method].flat()) {
      // Fastify adds a HEAD to each GET, and the CORS plugin an OPTIONS: neither is an endpoint of ours.
      if (method !== "HEAD" && method !== "OPTIONS") routes.add(`${method} ${route.url}`);
    }
  });
  app.addHook("onResponse", async (request, reply) => {
    const url = request.routeOptions?.url;
    const head = request.method === "HEAD";
    const endpoint = `${head ? "GET" : request.method} ${url}`;
    // The event stream counts itself, as it writes (routes/events.ts) - but not one turned away,
    // which is answered like any other request.
    if (endpoint === EVENTS && !reply.getHeader("content-length")) return;
    noteTraffic(endpoint === EVENTS ? eventStreamKey(request) : routes.has(endpoint) ? endpoint : UNKNOWN, {
      hits: 1,
      // What was declared, which for a body refused as too large is not what was read.
      bytesIn: Math.min(length(request.headers["content-length"]), bodyLimit),
      // A HEAD's answer states the length of a body it does not send.
      bytesOut: head ? 0 : length(reply.getHeader("content-length"))
    });
  });
}

// Adds what has been counted to this hour's rows. What could not be written is kept for next time.
export async function flushTraffic(): Promise<void> {
  if (pending.size === 0) return;
  const batch = [...pending];
  pending = new Map();
  try {
    await pool.query(
      `INSERT INTO api_traffic (hour,endpoint,hits,bytes_in,bytes_out)
       SELECT date_trunc('hour',now()),* FROM unnest($1::text[],$2::bigint[],$3::bigint[],$4::bigint[])
       ON CONFLICT (hour,endpoint) DO UPDATE SET hits=api_traffic.hits+excluded.hits,
         bytes_in=api_traffic.bytes_in+excluded.bytes_in, bytes_out=api_traffic.bytes_out+excluded.bytes_out`,
      [batch.map(([endpoint]) => endpoint), batch.map(([, t]) => t.hits), batch.map(([, t]) => t.bytesIn), batch.map(([, t]) => t.bytesOut)]);
  } catch (error) {
    for (const [endpoint, tally] of batch) noteTraffic(endpoint, tally);
    throw error;
  }
}
