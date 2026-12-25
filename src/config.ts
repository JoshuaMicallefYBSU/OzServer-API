import { z } from "zod";
import { DISCORD_WEBHOOK_PATTERN } from "./discord.js";

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  HOST: z.string().default("0.0.0.0"),
  PORT: z.coerce.number().int().positive().default(3000),
  DATABASE_URL: z.string().min(1),
  WEBSITE_ORIGIN: z.string().url().default("https://ozserver.org"),
  // Minutes a controller's sectors are held after their client stops calling, before runMaintenance
  // releases them (handing each to a covering parent position if one is staffed - see
  // maintenance.ts). Does not decide whether another controller may claim them in the meantime;
  // see PRESENCE_TIMEOUT_SECONDS.
  DISCONNECT_GRACE_MINUTES: z.coerce.number().positive().default(2),
  // Seconds without a request from a controller's client before they stop counting as present and
  // count as dropped: their sectors are kept for them until DISCONNECT_GRACE_MINUTES, but another
  // controller may take them by saying so (take_dropped - droppedOwner in routes/sectors.ts). Keep at about
  // twice the plugin's 3 s idle poll (OzServerOwnershipTracker.PollInterval): at or below the poll
  // interval, a connected controller whose poll lands slightly late would lose a sector.
  PRESENCE_TIMEOUT_SECONDS: z.coerce.number().positive().default(6),
  RESUME_WINDOW_MINUTES: z.coerce.number().positive().default(5),
  // Minutes after a controller leaves (their last request if they dropped, or their release-all)
  // within which a different controller connecting under the same callsign takes over the
  // position: its sectors that the previous controller still held, with their tags inside them
  // (handOverPosition in routes/sectors.ts). Outside it, or for anything the previous controller was
  // extending into, the tags are left with nobody.
  POSITION_HANDOVER_MINUTES: z.coerce.number().positive().default(2),
  FDR_RETAIN_MINUTES: z.coerce.number().positive().default(15),
  ATIS_RETAIN_MINUTES: z.coerce.number().positive().default(60),
  // Minutes an ATIS published with PUT /api/v1/vatsim/atis/:icao is kept after its last PUT before
  // runMaintenance deletes it. There is no withdraw, so a record otherwise leaves only by being
  // replaced; a plugin re-publishing an unchanged ATIS keeps it alive.
  NETWORK_ATIS_RETAIN_MINUTES: z.coerce.number().positive().default(90),
  // Requests one address may make in a ten second window before it is answered 429 (see app.ts).
  // A connected plugin makes two or three a second at its busiest, and a map viewer about the
  // same, so the default allows roughly ten of either behind one address.
  RATE_LIMIT_PER_10S: z.coerce.number().int().positive().default(300),
  // Open /events streams the process will hold at once, across every address (see events.ts).
  MAX_EVENT_SUBSCRIBERS: z.coerce.number().int().positive().default(500),
  // Reads GET /client-logs (Authorization: Bearer, or ?token=), which returns every controller's CID,
  // callsign and decision log for the last day. CONSOLE_TOKEN reads it too; only with neither set is
  // the endpoint public. At least 16 characters.
  CLIENT_LOGS_TOKEN: z.string().trim().min(16).optional(),
  // When set, PUT /api/v1/vatsim/atis/:icao requires it (Authorization: Bearer, or ?token=), and
  // the ATIS plugin must be given the same value. Unset leaves publishing an ATIS open to anyone
  // who can reach this API. At least 16 characters.
  ATIS_TOKEN: z.string().trim().min(16).optional(),
  // Required (Authorization: Bearer) by the /admin/messages routes the website's /console sends
  // messages to controllers through (routes/messages.ts). Unset turns those routes off entirely:
  // they put text into every controller's vatSys, so they are never open. At least 24 characters.
  // The website holds the same value server-side (OZSERVER_CONSOLE_TOKEN); it never reaches a browser.
  CONSOLE_TOKEN: z.string().trim().min(24).optional(),
  // Days a message is kept after it expires, with its receipts and replies, so the console can
  // still show who read and answered it.
  MESSAGE_RETAIN_DAYS: z.coerce.number().positive().default(14),
  // Days client log lines are kept - see maintenance.ts.
  CLIENT_LOG_RETAIN_DAYS: z.coerce.number().min(1).default(7),
  // Days the plugin's Perf log lines are kept. A Perf line is never removed before the other client
  // log lines are, whatever this says.
  PERF_LOG_RETAIN_DAYS: z.coerce.number().min(1).default(14),
  // The GitHub repository (owner/name) whose releases GET /plugin/release offers to the plugin's
  // updater. Either address of the plugin's own repository will do, before or after its move to
  // OzSystems (plugin-release.ts). The plugin downloads from nowhere else, so pointing this at any
  // other stops updates rather than redirecting them.
  PLUGIN_RELEASE_REPO: z.string().trim().regex(/^[\w.-]+\/[\w.-]+$/).default("JoshuaMicallefYBSU/OzServer-Plugin"),
  // When set, no release newer than this version is offered - for holding a release back while a
  // problem with it is looked into. It cannot downgrade anyone: the plugin only installs a version
  // higher than the one it is running. An empty value counts as unset.
  PLUGIN_RELEASE_MAX_VERSION: z.preprocess(value => value === "" ? undefined : value,
    z.string().trim().regex(/^v?\d+\.\d+(\.\d+){0,2}$/i).optional()),
  // When set, errors are relayed to this Discord webhook (see alerts.ts). The URL is a credential:
  // anyone holding it can post to the channel. An empty value counts as unset.
  DISCORD_WEBHOOK_URL: z.preprocess(value => value === "" ? undefined : value,
    z.string().trim().regex(DISCORD_WEBHOOK_PATTERN, "must be a Discord webhook URL").optional()),
  // Plugin log categories relayed to Discord, comma-separated. "Error" is what the plugin files
  // everything it shows in the vatSys Errors window under.
  DISCORD_LOG_CATEGORIES: z.string().default("Error")
    .transform(value => value.split(",").map(category => category.trim()).filter(Boolean)),
  // When set, live network stats are kept up to date in this webhook's channel (live-stats.ts): a
  // handful of embeds, edited in place. A credential, like DISCORD_WEBHOOK_URL.
  DISCORD_LIVE_WEBHOOK_URL: z.preprocess(value => value === "" ? undefined : value,
    z.string().trim().regex(DISCORD_WEBHOOK_PATTERN, "must be a Discord webhook URL").optional()),
  // Messages already in the channel for embeds this database has no record of, as
  // "key=messageId,key=messageId" - adopted on the first run instead of posting new ones.
  DISCORD_LIVE_MESSAGE_IDS: z.string().default("")
    .transform(value => new Map(value.split(",").map(pair => pair.trim().split("="))
      .filter((pair): pair is [string, string] => pair.length === 2 && /^\d+$/.test(pair[1] ?? ""))
      .map(([key, id]) => [key.trim(), id] as const))),
  LIVE_STATS_INTERVAL_SECONDS: z.coerce.number().int().min(30).default(60),
  // Whether the live network is recorded during the division's events (records.ts). "false" or "0"
  // turns it off; what has been recorded is still served.
  RECORD_EVENTS: z.string().default("true").transform(value => !/^(false|0|no|off)$/i.test(value.trim())),
  // The VATSIM divisions whose events (my.vatsim.net) are recorded, comma separated: one for each
  // region (regions.ts EVENT_DIVISIONS) unless set.
  EVENTS_DIVISIONS: z.string().default("PAC,NZ,MCO").transform(value => [...new Set(value.split(",").map(d => d.trim().toUpperCase()).filter(Boolean))])
    .refine(list => list.length > 0 && list.every(d => /^\w{2,8}$/.test(d)), { message: "EVENTS_DIVISIONS: VATSIM division codes, comma separated." }),
  EVENTS_SYNC_MINUTES: z.coerce.number().min(1).max(1440).default(10),
  RECORD_INTERVAL_SECONDS: z.coerce.number().int().min(5).max(300).default(15),
  // Minutes recorded before an event's start and after its end.
  RECORD_LEAD_MINUTES: z.coerce.number().min(0).default(15),
  RECORD_TRAIL_MINUTES: z.coerce.number().min(0).default(30),
  // Whether controller connections are recorded for the website's /my-stats (sessions.ts), and how
  // often. "false" or "0" turns it off; what has been recorded is still served.
  RECORD_SESSIONS: z.string().default("true").transform(value => !/^(false|0|no|off)$/i.test(value.trim())),
  SESSION_INTERVAL_SECONDS: z.coerce.number().int().min(5).max(120).default(15),
  // The website's server sends it to read one controller's sessions (GET /api/v1/controller-sessions).
  // CONSOLE_TOKEN is accepted too; with neither set the route answers 404.
  SESSIONS_TOKEN: z.string().trim().min(24).optional()
});

export const config = schema.parse(process.env);
