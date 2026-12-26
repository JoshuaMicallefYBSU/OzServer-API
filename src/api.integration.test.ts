import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { brotliDecompressSync, gunzipSync, gzipSync } from "node:zlib";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// End-to-end tests of the routes against a real Postgres: the claim, transfer, resume and sweep
// rules are almost entirely SQL plus the order things happen in.
//
// Needs TEST_DATABASE_URL pointing at a database this may wipe (it drops and recreates the public
// schema). Skipped when that is not set, so `npm test` still runs everywhere; CI sets it.
//
//   docker run --rm -d -p 55432:5432 -e POSTGRES_PASSWORD=test postgres:17-alpine
//   TEST_DATABASE_URL=postgres://postgres:test@localhost:55432/postgres npm test
const databaseUrl = process.env.TEST_DATABASE_URL;

type Identity = { cid: number; callsign: string; server?: string };

describe.skipIf(!databaseUrl)("API against Postgres", () => {
  let app: FastifyInstance;
  let db: pg.Client;
  let runMaintenance: () => Promise<void>;

  const body = (who: Identity, extra: Record<string, unknown> = {}) =>
    ({ ...extra, controller_cid: who.cid, controller_callsign: who.callsign, server: who.server ?? "live" });
  // Each test calls from an address of its own. The rate limit (app.ts) counts per address over ten
  // seconds, and the whole suite from one address passes it on a fast machine: later tests were
  // answered 429 instead of what they were testing.
  let testNumber = 0;
  let remoteAddress = "127.0.0.1";
  const post = (url: string, who: Identity, extra: Record<string, unknown> = {}) =>
    app.inject({ method: "POST", url: `/api/v1${url}`, payload: body(who, extra), remoteAddress });
  const get = (url: string, who: Identity) =>
    app.inject({
      method: "GET",
      url: `/api/v1${url}?controller_cid=${who.cid}&controller_callsign=${who.callsign}&server=${who.server ?? "live"}`,
      remoteAddress
    });
  const mine = async (who: Identity) =>
    ((await get("/sectors/sync", who)).json().mine as Array<{ name: string }>).map(sector => sector.name).sort();
  // Makes a controller look as though their client stopped calling a while ago.
  const goQuiet = (who: Identity, seconds = 60) => db.query(
    "UPDATE sector_ownerships SET last_seen_online_at=now()-($2*interval '1 second') WHERE controller_cid=$1",
    [who.cid, seconds]);

  // GRP is a position's primary sector. Its own position is GRP + INA; it also covers OUT top-down
  // (a neighbouring TCU's sector, say) without that being part of the position.
  const primary: Identity = { cid: 1000001, callsign: "XX-GRP_CTR" };
  const extender: Identity = { cid: 1000002, callsign: "XX-FAR_CTR" };
  const third: Identity = { cid: 1000003, callsign: "XX-OTH_CTR" };
  const consoleToken = "test-console-token-0123456789";

  beforeAll(async () => {
    process.env.DATABASE_URL = databaseUrl;
    // Short, so the startup grace that suspends presence checks and the sweep (see presence.ts) is
    // over after the wait below, but long enough that "just claimed" still reads as present on a
    // slow CI runner.
    process.env.PRESENCE_TIMEOUT_SECONDS = "2";
    process.env.DISCONNECT_GRACE_MINUTES = "0.05";
    process.env.CONSOLE_TOKEN = consoleToken;

    db = new pg.Client({ connectionString: databaseUrl });
    await db.connect();
    await db.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    const directory = resolve(process.cwd(), "migrations");
    for (const name of (await readdir(directory)).filter(file => file.endsWith(".sql")).sort()) {
      await db.query(await readFile(resolve(directory, name), "utf8"));
    }
    // name and full_name are separate parameters on purpose: the columns are varchar and text, and
    // Postgres refuses to infer one parameter as both.
    const sector = (name: string, callsign: string | null, responsible: string[]) => db.query(
      "INSERT INTO sectors (name,full_name,callsign,type,responsible_sectors) VALUES ($1,$2,$3,'CTR',$4)",
      [name, name, callsign, JSON.stringify(responsible)]);
    await sector("GRP", "XX-GRP_CTR", ["INA", "OUT"]);
    await sector("INA", "XX-INA_CTR", []);
    await sector("OUT", "XX-OUT_APP", []);
    await sector("FAR", "XX-FAR_CTR", []);
    // FAR on 128.400, and a tower elsewhere sharing it: an en-route controller on 128.400 works FAR
    // only (external-control.ts frequencySectors). Set before the app starts, which caches sectors.
    await db.query("UPDATE sectors SET frequency='128.400' WHERE name='FAR'");
    await db.query(`INSERT INTO sectors (name,full_name,callsign,type,frequency,responsible_sectors)
                    VALUES ('ZZ ADC','Zed Tower','ZZ_TWR','TWR','128.400','[]')`);
    // GUN and COL share 133.150, and only COL is in XX's unit.
    await db.query(`INSERT INTO sectors (name,full_name,callsign,type,frequency,responsible_sectors)
                    VALUES ('GUN','Gundagai','YY-GUN_CTR','CTR','133.150','[]'),
                           ('COL','Brisbane Radio (Coral)','XX-COL_FSS','FSS','133.150','[]')`);
    await db.query(
      "INSERT INTO sectors (name,full_name,callsign,type,responsible_sectors) VALUES ('XX FMP','XX FMP','XX_FMP','FMP','[]')");
    // The map places an ATIS at its airport's position, so an airport the dataset has no position
    // for cannot be drawn at all - see /map/atis.
    await db.query(
      `INSERT INTO positions (name,asmgcs_airport,default_lat,default_lon)
       VALUES ('YSSY_SMC','YSSY',-33.94,151.18),('YBBN_SMC','YBBN',-27.38,153.12)`);

    app = await (await import("./app.js")).buildApp();
    runMaintenance = (await import("./maintenance.js")).runMaintenance;
    await new Promise(done => setTimeout(done, 3_300));
  }, 30_000);

  afterAll(async () => {
    await app?.close();
    await (await import("./db.js")).pool.end();
    await db?.end();
  });

  beforeEach(async () => {
    testNumber++;
    remoteAddress = `10.0.${Math.floor(testNumber / 250)}.${(testNumber % 250) + 1}`;
    await db.query("TRUNCATE sector_ownerships, sector_requests, flight_data_records, client_logs, resume_snapshots, network_atis, atis_broadcasts, arrival_sequences, arrival_list_viewers");
  });

  it("answers an unchanged sector check with nothing, and still counts it as being there", async () => {
    await post("/sectors/GRP/claim", primary);
    const check = (tag?: string) => app.inject({
      method: "GET", remoteAddress, headers: tag ? { "if-none-match": tag } : {},
      url: `/api/v1/sectors/sync?controller_cid=${primary.cid}&controller_callsign=${primary.callsign}&server=live`
    });
    // The first calls put this client on the list of those running the plugin, which is in the answer.
    await check();
    const first = await check();
    const tag = String(first.headers.etag);
    expect(first.json().mine.length).toBeGreaterThan(0);

    await db.query("UPDATE sector_ownerships SET last_seen_online_at=now()-interval '90 seconds'");
    // As Caddy hands it back after compressing the answer.
    const same = await check(tag.replace(/"$/, '-gzip"'));
    expect(same.statusCode).toBe(304);
    expect(same.rawPayload.length).toBe(0);
    expect((await db.query("SELECT bool_and(last_seen_online_at > now()-interval '5 seconds') AS fresh FROM sector_ownerships")).rows[0].fresh).toBe(true);

    await post("/sectors/INA/release", primary);
    const changed = await check(tag);
    expect(changed.statusCode).toBe(200);
    expect(changed.headers.etag).not.toBe(tag);
  });

  it("rejects a request with no controller identity", async () => {
    expect((await app.inject({ method: "POST", url: "/api/v1/sectors/GRP/claim", payload: {} })).statusCode).toBe(401);
  });

  it("claims a sector together with everything it covers", async () => {
    expect((await post("/sectors/GRP/claim", primary)).statusCode).toBe(201);
    expect(await mine(primary)).toEqual(["GRP", "INA", "OUT"]);
  });

  it("refuses to take a sector from a controller who is still present", async () => {
    await post("/sectors/INA/claim", extender);
    const response = await post("/sectors/INA/claim", third);
    expect(response.statusCode).toBe(409);
    expect(response.json().conflicts[0]).toMatchObject({ sector: "INA", owner: { cid: extender.cid } });
  });

  it("serves the ops picture: each controller with every sector they hold, and the requests between them", async () => {
    await post("/sectors/GRP/claim", primary);
    await post("/sectors/FAR/claim", extender);
    expect((await post("/sectors/GRP/request", extender)).statusCode).toBe(201);

    const response = await app.inject({ method: "GET", url: "/api/v1/map/ops?server=live" });
    expect(response.statusCode).toBe(200);
    const ops = response.json();
    expect(ops.ownerships.map((row: { sector: string }) => row.sector).sort()).toEqual(["FAR", "GRP", "INA", "OUT"]);
    const holder = ops.controllers.find((controller: { cid: number }) => controller.cid === primary.cid);
    expect(holder).toMatchObject({ callsign: primary.callsign, home_sector: "GRP", online: true, is_flow: false });
    expect([...holder.sectors].sort()).toEqual(["GRP", "INA", "OUT"]);
    expect(ops.requests.some((row: { sector: string; requesting_cid: number; target_cid: number }) =>
      row.sector === "GRP" && row.requesting_cid === extender.cid && row.target_cid === primary.cid)).toBe(true);

    expect((await app.inject({ method: "GET", url: "/api/v1/map/ops" })).statusCode).toBe(400);
  });

  describe("a sector whose owner dropped", () => {
    beforeEach(async () => {
      await post("/sectors/INA/claim", extender);
      await goQuiet(extender);
    });

    it("is kept for them, and the claimer is told whose it is and until when", async () => {
      const refused = await post("/sectors/INA/claim", third);
      expect(refused.statusCode).toBe(409);
      const [conflict] = refused.json().conflicts;
      expect(conflict).toMatchObject({ sector: "INA", owner: { cid: extender.cid, callsign: extender.callsign, dropped: true } });
      // DISCONNECT_GRACE_MINUTES after they were last heard from (0.05 here, set above).
      expect(Date.parse(conflict.owner.released_at) - Date.parse(conflict.owner.last_seen_at)).toBe(0.05 * 60_000);
      expect(await mine(extender)).toEqual(["INA"]);
    });

    it("is taken by a claim that says so", async () => {
      expect((await post("/sectors/INA/claim", third, { take_dropped: true })).statusCode).toBe(201);
      expect(await mine(third)).toEqual(["INA"]);
      expect(await mine(extender)).toEqual([]);
    });

    it("is shown as theirs, dropped, to everyone else", async () => {
      const controlled = (await get("/sectors/sync", third)).json().controlled;
      expect(controlled).toContainEqual(expect.objectContaining({ name: "INA", owner: expect.objectContaining({ callsign: extender.callsign, dropped: true }) }));
    });

    it("cannot be requested from them, since nobody can answer", async () => {
      const response = await post("/sectors/INA/request", third);
      expect(response.statusCode).toBe(409);
      expect(response.json().dropped).toMatchObject({ callsign: extender.callsign });
    });

    it("goes to a controller under their callsign without being asked", async () => {
      expect((await post("/sectors/INA/claim", { cid: 1000009, callsign: extender.callsign })).statusCode).toBe(201);
    });

    it("is taken through a commit that says so, and listed as a conflict in one that does not", async () => {
      const left = (await post("/sectors/commit", third, { claim: ["INA"] })).json().result;
      expect(left.skipped).toEqual(["INA"]);
      expect(left.conflicts).toMatchObject([{ sector: "INA", owner: { dropped: true } }]);
      expect((await post("/sectors/commit", third, { claim: ["INA"], take_dropped: true })).json().result.claimed).toEqual(["INA"]);
    });
  });

  describe("a primary logging on over a controller who extended into its airspace", () => {
    beforeEach(async () => {
      await post("/sectors/INA/claim", extender);
      await post("/sectors/OUT/claim", extender);
    });

    it("does not take its own position off a present controller - it has to ask", async () => {
      const first = await post("/sectors/GRP/claim", primary, { primary_group: ["GRP", "INA"] });
      expect(first.statusCode).toBe(409);
      expect(first.json().conflicts.map((conflict: { sector: string }) => conflict.sector).sort()).toEqual(["INA", "OUT"]);
      expect(await mine(extender)).toEqual(["INA", "OUT"]);

      // What is free is still claimable around the contested pieces.
      expect((await post("/sectors/GRP/claim", primary, { exclude: ["INA", "OUT"] })).statusCode).toBe(201);
      expect(await mine(primary)).toEqual(["GRP"]);
      expect(await mine(extender)).toEqual(["INA", "OUT"]);
    });

    it("answers a claim with every covered sector carved out as nothing to do, not as a missing sector", async () => {
      // The retry a client makes after a 409 that contested everything the claim covers.
      await post("/sectors/GRP/claim", extender, { exclude: ["INA", "OUT"] });
      const contested = await post("/sectors/GRP/claim", primary);
      expect(contested.statusCode).toBe(409);
      expect(contested.json().conflicts).toHaveLength(3);

      const retried = await post("/sectors/GRP/claim", primary, { exclude: ["GRP", "INA", "OUT"] });
      expect(retried.statusCode).toBe(201);
      expect(retried.json()).toEqual([]);
      expect(await mine(extender)).toEqual(["GRP", "INA", "OUT"]);
      // A sector that really does not exist is still told apart.
      expect((await post("/sectors/NOPE/claim", primary)).statusCode).toBe(404);
    });

    it("refuses a sector to the controller logged on as it while someone present holds it", async () => {
      const response = await post("/sectors/INA/claim", { cid: 1000004, callsign: "XX-INA_CTR" });
      expect(response.statusCode).toBe(409);
      expect(await mine(extender)).toEqual(["INA", "OUT"]);
    });

    it("gets its own position once the holder accepts the request", async () => {
      await post("/sectors/GRP/claim", primary, { exclude: ["INA", "OUT"] });
      const requested = await post("/sectors/INA/request", primary);
      expect(requested.statusCode).toBe(201);
      expect((await post(`/sector-requests/${requested.json().id}/accept`, extender)).statusCode).toBe(200);
      expect(await mine(primary)).toEqual(["GRP", "INA"]);
      expect(await mine(extender)).toEqual(["OUT"]);
    });

    it("claims covered airspace nobody present is working once told it is a dropped controller's", async () => {
      await goQuiet(extender);
      const held = await post("/sectors/GRP/claim", primary, { primary_group: ["GRP", "INA"] });
      expect(held.statusCode).toBe(409);
      expect(held.json().conflicts.every((conflict: { owner: { dropped?: boolean } }) => conflict.owner.dropped)).toBe(true);
      expect((await post("/sectors/GRP/claim", primary, { take_dropped: true })).statusCode).toBe(201);
      expect(await mine(primary)).toEqual(["GRP", "INA", "OUT"]);
    });

    it("clears requests left pointing at a controller whose sector was taken after they went quiet", async () => {
      expect((await post("/sectors/INA/request", third)).statusCode).toBe(201);
      await goQuiet(extender);
      await post("/sectors/GRP/claim", primary, { take_dropped: true });
      expect((await get("/sector-requests", third)).json().by_me).toEqual([]);
      // Which is what lets them ask the new owner instead.
      expect((await post("/sectors/INA/request", third)).statusCode).toBe(201);
    });
  });

  describe("a claim over a controller logged on inside the group", () => {
    const member: Identity = { cid: 1000004, callsign: "XX-INA_CTR" };

    it("is told when the sector it names is theirs, rather than being answered as if it worked", async () => {
      await post("/sectors/INA/claim", member);
      const response = await post("/sectors/INA/claim", third);
      expect(response.statusCode).toBe(409);
      expect(response.json().conflicts).toEqual([{ sector: "INA", owner: { cid: member.cid, callsign: member.callsign } }]);
    });

    it("quietly leaves them what it merely covers", async () => {
      await post("/sectors/INA/claim", member);
      const response = await post("/sectors/GRP/claim", primary);
      expect(response.statusCode).toBe(201);
      expect(await mine(primary)).toEqual(["GRP", "OUT"]);
      expect(await mine(member)).toEqual(["INA"]);
    });

    it("leaves them their position when they have dropped and a claim takes another dropped controller's", async () => {
      // member is logged on as INA; extender is working GRP and OUT around them. Both drop.
      await post("/sectors/INA/claim", member);
      await post("/sectors/GRP/claim", extender);
      expect(await mine(extender)).toEqual(["GRP", "OUT"]);
      await goQuiet(member);
      await goQuiet(extender);
      // Asked about extender only: INA was withheld, not listed.
      const asked = await post("/sectors/GRP/claim", third);
      expect(asked.statusCode).toBe(409);
      expect(asked.json().conflicts.map((conflict: { sector: string }) => conflict.sector).sort()).toEqual(["GRP", "OUT"]);
      expect((await post("/sectors/GRP/claim", third, { take_dropped: true })).statusCode).toBe(201);
      expect(await mine(third)).toEqual(["GRP", "OUT"]);
      expect(await mine(member)).toEqual(["INA"]);
    });

    it("still leaves them the rest of what they hold there once their own sector is carved out", async () => {
      // The client excludes the sectors it knows the logged-on position is made of. What that
      // controller holds inside the group beyond those is still theirs, and not a conflict.
      await post("/sectors/INA/claim", member);
      await post("/sectors/OUT/claim", member);
      const response = await post("/sectors/GRP/claim", primary, { exclude: ["INA"] });
      expect(response.statusCode).toBe(201);
      expect(await mine(primary)).toEqual(["GRP"]);
      expect(await mine(member)).toEqual(["INA", "OUT"]);
    });
  });

  it("transfers a sector when its owner accepts a request, and only then", async () => {
    await post("/sectors/INA/claim", extender);
    const requested = await post("/sectors/INA/request", third);
    expect(requested.statusCode).toBe(201);
    const id = requested.json().id;

    expect((await post(`/sector-requests/${id}/accept`, third)).statusCode).toBe(403);
    expect((await post(`/sector-requests/${id}/accept`, extender)).statusCode).toBe(200);
    expect(await mine(third)).toEqual(["INA"]);
    expect(await mine(extender)).toEqual([]);
  });

  it("does not hand a sector to a requester whose plugin has gone", async () => {
    await post("/sectors/INA/claim", extender);
    const gone: Identity = { cid: 1000014, callsign: "XX-GON_CTR" };
    const id = (await post("/sectors/INA/request", gone)).json().id;
    await db.query("UPDATE plugin_clients SET last_seen_at=now()-interval '1 minute' WHERE controller_cid=$1", [gone.cid]);

    expect((await post(`/sector-requests/${id}/accept`, extender)).statusCode).toBe(403);
    expect(await mine(extender)).toEqual(["INA"]);
    // And it stops being offered.
    expect((await get("/sector-requests", extender)).json().from_me).toEqual([]);
  });

  it("keeps the plugin's Perf log lines for two weeks and every other client log line for a week", async () => {
    const line = (category: string, message: string, age: string) => db.query(
      `INSERT INTO client_logs (controller_cid,controller_callsign,category,message,logged_at,created_at)
       VALUES ($1,$2,$3,$4,now()-$5::interval,now()-$5::interval)`,
      [extender.cid, extender.callsign, category, message, age]);
    await line("Perf", "perf an hour ago", "1 hour");
    await line("Perf", "perf nine days ago", "9 days");
    await line("Perf", "perf thirteen days ago", "13 days");
    await line("Perf", "perf fifteen days ago", "15 days");
    await line("Couple", "other an hour ago", "1 hour");
    await line("Couple", "other six days ago", "6 days");
    await line("Couple", "other eight days ago", "8 days");
    // Only an exact match is kept: a category that merely starts the same is an ordinary line.
    await line("Performance", "lookalike nine days ago", "9 days");

    await runMaintenance();

    const kept = (await db.query("SELECT message FROM client_logs ORDER BY created_at DESC")).rows.map(row => row.message);
    expect(kept.sort()).toEqual(["other an hour ago", "other six days ago", "perf an hour ago", "perf nine days ago", "perf thirteen days ago"]);
  });

  it("settles who a departure goes to, once their own plugin is calling", async () => {
    await post("/sectors/FAR/claim", extender);
    const flights = [{ callsign: "QFA1", sector: "FAR", source: "rules" }];
    expect((await post("/fdr/departures", third, { flights })).json()).toEqual({ departures: [] });
    const answer = { departures: [{ callsign: "QFA1", sector: "FAR", controller_callsign: extender.callsign }] };
    expect((await post("/fdr/departures", extender, { flights: [] })).json()).toEqual(answer);
    expect((await post("/fdr/departures", third, { flights })).json()).toEqual(answer);
    expect((await post("/fdr/departures", third, { flights: [{ callsign: "QFA1" }] })).statusCode).toBe(422);

    // It departs, its controller takes it, and the log says so.
    const push = { callsign: "QFA1", current_sector: "FAR", authority_sector: "FAR", atd: "2026-12-26T00:00:00Z" };
    await post("/fdr/batch", extender, { flights: [{ ...push, state: "STATE_HANDOVER_FIRST", controlling_cid: null, controlling_callsign: null }] });
    await post("/fdr/batch", extender, { flights: [{ ...push, state: "STATE_CONTROLLED", controlling_cid: extender.cid, controlling_callsign: extender.callsign }] });
    await post("/fdr/departures", third, { flights: [] });
    const logged = (await db.query("SELECT context FROM client_logs WHERE category='Departure' ORDER BY id")).rows.map(row => row.context);
    expect(logged).toMatchObject([
      { action: "departure_left", reason: "not_taking_part" },
      { action: "departure_settled", controller: extender.callsign },
      { action: "departure_outcome", result: "as_settled", tracked_by: extender.callsign }]);
  });

  it("drops a request nobody is waiting on any more, at the sweep", async () => {
    await post("/sectors/INA/claim", extender);
    const gone: Identity = { cid: 1000015, callsign: "XX-LFT_CTR" };
    await post("/sectors/INA/request", gone);
    await post("/sectors/INA/request", third);
    await db.query("UPDATE sector_requests SET created_at=now()-interval '10 minutes'");
    await db.query("UPDATE plugin_clients SET last_seen_at=now()-interval '10 minutes' WHERE controller_cid=$1", [gone.cid]);
    await get("/sectors/sync", extender);
    await runMaintenance();
    expect((await get("/sector-requests", extender)).json().from_me.map((row: { requesting_cid: number }) => row.requesting_cid)).toEqual([third.cid]);
  });

  describe("a flow (FMP) position", () => {
    const flow: Identity = { cid: 1000004, callsign: "XX_FMP" };

    it("holds its own FMP sector", async () => {
      expect((await post("/sectors/XX%20FMP/claim", flow)).statusCode).toBe(201);
      expect(await mine(flow)).toEqual(["XX FMP"]);
    });

    it("cannot claim enroute or TMA airspace, even when nobody holds it", async () => {
      const response = await post("/sectors/GRP/claim", flow);
      expect(response.statusCode).toBe(403);
      expect(await mine(flow)).toEqual([]);

      const committed = await post("/sectors/commit", flow, { claim: ["INA", "XX FMP"] });
      expect(committed.json().result.failed).toEqual(["INA"]);
      expect(await mine(flow)).toEqual(["XX FMP"]);
    });

    it("cannot request airspace nobody holds", async () => {
      expect((await post("/sectors/INA/request", flow)).statusCode).toBe(403);
      expect((await post("/sectors/commit", flow, { request: ["INA"] })).json().result.failed).toEqual(["INA"]);
      expect(await mine(flow)).toEqual([]);
    });

    it("can take a held sector as relief cover once its controller accepts", async () => {
      await post("/sectors/INA/claim", extender);
      // Claiming it is still refused - it has to be asked for.
      expect((await post("/sectors/INA/claim", flow)).statusCode).toBe(403);
      const requested = await post("/sectors/INA/request", flow);
      expect(requested.statusCode).toBe(201);
      expect(await mine(extender)).toEqual(["INA"]);

      expect((await post(`/sector-requests/${requested.json().id}/accept`, extender)).statusCode).toBe(200);
      expect(await mine(flow)).toEqual(["INA"]);
      expect(await mine(extender)).toEqual([]);
    });
  });

  it("answers malformed ids and bodies as client errors, not server faults", async () => {
    expect((await post("/sector-requests/not-a-number/accept", extender)).statusCode).toBe(403);
    expect((await post("/sector-requests/not-a-number/reject", extender)).statusCode).toBe(403);
    expect((await post("/sector-requests/accept-batch", extender, { request_ids: "1,2" })).statusCode).toBe(422);
    expect((await post("/sectors/INA/claim", extender, { exclude: "INA" })).statusCode).toBe(422);
    const logs = async (query: string, token = consoleToken) => (await app.inject({
      method: "GET", url: `/api/v1/client-logs?${query}`, headers: token ? { authorization: `Bearer ${token}` } : {}
    })).statusCode;
    expect(await logs("since=banana")).toBe(400);
    expect(await logs("limit=-5")).toBe(400);
    expect(await logs("since=2%20hours&limit=10")).toBe(200);
    // They name controllers: not readable without the token.
    expect(await logs("since=2%20hours&limit=10", "")).toBe(401);
    expect(await logs("since=2%20hours&limit=10", "not-the-console-token-000")).toBe(401);
    expect((await app.inject({ method: "GET", url: "/api/v1/events" })).statusCode).toBe(400);
  });

  it("gives everything back on release-all and restores it on resume", async () => {
    await post("/sectors/GRP/claim", primary);
    expect((await post("/sectors/release-all", primary)).statusCode).toBe(204);
    expect(await mine(primary)).toEqual([]);

    const resumed = await post("/sectors/resume", primary);
    expect(resumed.json().resumed.sort()).toEqual(["GRP", "INA", "OUT"]);
    expect(await mine(primary)).toEqual(["GRP", "INA", "OUT"]);
  });

  it("closes a stale session under another callsign when the controller comes back as a new one", async () => {
    await post("/sectors/INA/claim", extender);
    await goQuiet(extender);
    const returning = { cid: extender.cid, callsign: "XX-NEW_CTR" };
    await post("/sectors/resume", returning);
    expect(await mine(returning)).toEqual([]);
  });

  it("leaves a second live session under the same cid alone", async () => {
    await post("/sectors/INA/claim", extender);
    await post("/sectors/resume", { cid: extender.cid, callsign: "XX-NEW_CTR" });
    expect(await mine(extender)).toEqual(["INA"]);
  });

  describe("flight data", () => {
    const flight = (extra: Record<string, unknown>) => ({ flights: [{ callsign: "QFA1", ...extra }] });
    const record = async () => (await get("/fdr/QFA1", extender)).json();

    it("keeps a value a later partial push does not mention", async () => {
      await post("/fdr/batch", extender, flight({ cfl_lower: 110, cfl_upper: 130, route: "DCT" }));
      await post("/fdr/batch", extender, flight({ lat: -33.9, lon: 151.2 }));
      expect(await record()).toMatchObject({ cfl_lower: 110, cfl_upper: 130, route: "DCT", lat: -33.9 });
    });

    it("clears a value a later push sends as an explicit null", async () => {
      await post("/fdr/batch", extender, flight({ cfl_lower: 110, cfl_upper: 130 }));
      await post("/fdr/batch", extender, flight({ cfl_lower: null, cfl_upper: 130 }));
      expect(await record()).toMatchObject({ cfl_lower: null, cfl_upper: 130 });
    });

    it("refuses a push for a flight another controller with sectors holds", async () => {
      await post("/sectors/INA/claim", extender);
      await post("/fdr/batch", extender, flight({ controlling_cid: extender.cid, controlling_callsign: extender.callsign, current_sector: "INA" }));
      const refused = await post("/fdr/batch", third, flight({ controlling_cid: third.cid, controlling_callsign: third.callsign, current_sector: "INA" }));
      expect(refused.json().results).toEqual([{ callsign: "QFA1", updated: false }]);
      expect((await record()).controlling_cid).toBe(extender.cid);
    });

    it("lets the controller a flight was handed to take it before it leaves the giver's sector", async () => {
      const held = (who: Identity, state: string) => post("/fdr/batch", who, flight({
        controlling_cid: who.cid, controlling_callsign: who.callsign, current_sector: "INA", state
      }));
      await post("/sectors/INA/claim", extender);
      await post("/sectors/FAR/claim", third);
      await held(extender, "STATE_CONTROLLED");

      // Not offered yet, so somebody else reporting it as theirs is still refused.
      expect((await held(third, "STATE_CONTROLLED")).json().results).toEqual([{ callsign: "QFA1", updated: false }]);

      await held(extender, "STATE_HANDOVER");
      // A second controller's own handover state is the stale give-away push, not an acceptance.
      expect((await held(third, "STATE_HANDOVER")).json().results).toEqual([{ callsign: "QFA1", updated: false }]);
      expect((await held(third, "STATE_CONTROLLED")).json().results).toEqual([{ callsign: "QFA1", updated: true }]);
      expect(await record()).toMatchObject({ controlling_cid: third.cid, state: "STATE_CONTROLLED", current_sector: "INA" });

      // And the giver's late push does not take it back.
      expect((await held(extender, "STATE_HANDOVER")).json().results).toEqual([{ callsign: "QFA1", updated: false }]);
      expect((await record()).controlling_cid).toBe(third.cid);

      // It is logged as the tail of the handoff, not as a refusal.
      const logged = (await db.query(
        "SELECT controller_cid FROM client_logs WHERE category='ServerFDR' AND context->>'action'=$1 AND context->>'fdr_callsign'='QFA1' AND logged_at > now()-interval '30 seconds' AND controller_cid=$2",
        ["fdr_update_superseded", extender.cid])).rowCount;
      expect(logged).toBe(1);
    });

    it("takes an untracked report from the controller holding the FDR's data authority sector, and no one else", async () => {
      await post("/sectors/INA/claim", extender);
      await post("/sectors/FAR/claim", third);
      await post("/fdr/batch", extender, flight({ controlling_cid: extender.cid, controlling_callsign: extender.callsign, state: "STATE_CONTROLLED" }));

      const untracked = (who: Identity, authority: string) => post("/fdr/batch", who, flight({
        controlling_cid: null, controlling_callsign: null, authority_sector: authority, state: "STATE_COORDINATED"
      }));
      // Not the data authority: refused.
      expect((await untracked(third, "INA")).json().results).toEqual([{ callsign: "QFA1", updated: false }]);
      // The holder of the authority sector: the tag was dropped, and the record now says so.
      expect((await untracked(third, "FAR")).json().results).toEqual([{ callsign: "QFA1", updated: true }]);
      expect(await record()).toMatchObject({ controlling_cid: null, authority_sector: "FAR", state: "STATE_COORDINATED" });

      // An aircraft with no live position is still served to the map.
      const aircraft = (await app.inject({ method: "GET", url: "/api/v1/map/aircraft?server=live" })).json();
      expect(aircraft.map((row: { callsign: string }) => row.callsign)).toContain("QFA1");
    });

    it("keeps an aircraft's position current from a stand-in while its controller has dropped off, and keeps their name on it", async () => {
      await post("/sectors/INA/claim", extender);
      await post("/sectors/FAR/claim", third);
      await post("/fdr/batch", extender, flight({ controlling_cid: extender.cid, controlling_callsign: extender.callsign, state: "STATE_CONTROLLED", lat: -33.9, lon: 151.2 }));

      // Gone quiet, but still within the grace period: their sectors are still theirs.
      await goQuiet(extender, 60);
      const standIn = await post("/fdr/batch", third, flight({
        controlling_cid: null, controlling_callsign: null, authority_sector: "FAR", state: "STATE_UNCONTROLLED", lat: -34.5, lon: 150.9
      }));
      expect(standIn.json().results).toEqual([{ callsign: "QFA1", updated: true }]);
      expect(await record()).toMatchObject({ controlling_cid: extender.cid, state: "STATE_CONTROLLED", lat: -34.5, lon: 150.9 });

      // Once the sweep has released their sectors, an untracked report is just that.
      await db.query("DELETE FROM sector_ownerships WHERE controller_cid=$1", [extender.cid]);
      await post("/fdr/batch", third, flight({ controlling_cid: null, controlling_callsign: null, authority_sector: "FAR", state: "STATE_UNCONTROLLED", lat: -35, lon: 150.5 }));
      expect(await record()).toMatchObject({ controlling_cid: null, state: "STATE_UNCONTROLLED", lat: -35 });
    });

    it("keeps the last route when a push leaves it out, and serves it apart from the aircraft feed", async () => {
      const route = [{ n: "YSSY", lat: -33.9461, lon: 151.1772 }, { n: "RIVET", lat: -34.1, lon: 150.6 }, { n: "YMML", lat: -37.6733, lon: 144.8433 }];
      await post("/fdr/batch", extender, flight({ route_points: route, route_next_index: 1 }));
      await post("/fdr/batch", extender, flight({ route_next_index: 2, lat: -35, lon: 149 }));

      const routes = (await app.inject({ method: "GET", url: "/api/v1/map/routes?server=live" })).json();
      expect(routes).toEqual([{ callsign: "QFA1", route_points: route, route_next_index: 2 }]);

      const [row] = (await app.inject({ method: "GET", url: "/api/v1/map/aircraft?server=live" })).json();
      expect(row).toMatchObject({ callsign: "QFA1", has_route: true });
      expect(row.route_points).toBeUndefined();
    });

    it("serves the poll its state view without the flight plan, and the full record without the parameter", async () => {
      const plan = {
        route: "DCT RIVET H65 RAZZI Q29 LIZZI", remarks: "PBN/A1B1C1D1L1O1S2 DOF/261126 REG/VHABC", flight_rules: "I",
        aircraft_type: "B738", aircraft_wake: "M", aircraft_equip: "SDE3FGHIRWY", aircraft_surv_equip: "LB1",
        aircraft_count: 1, dep_airport: "YSSY", des_airport: "YMML", dep_lat: -33.9, dep_lon: 151.2, des_lat: -37.7,
        des_lon: 144.8, rfl: 36000, tas: 450, eet_minutes: 85, text_only: false, receive_only: false,
        sid_star_string: "RIVET", runway_string: "34L", departure_runway: "34L",
        altitude: 24000, heading: 230, vertical_rate: 1800,
        route_points: [{ n: "YSSY", lat: -33.9461, lon: 151.1772 }], route_next_index: 1
      };
      // What the plugin's poll reads off the list (LabelStateMirror, FdrResumeActivation).
      const state = {
        state: "STATE_CONTROLLED", cfl_lower: 110, cfl_upper: 130, label_op_data: "MIN", global_op_data: "H240",
        otd_left: 5, otd_right: 0, c_prompt: true, dropped: false, assigned_ssr_code: 1234,
        etd: "2026-11-26T08:00:00.000Z", atd: "2026-11-26T08:04:00.000Z", authority_sector: "INA",
        lat: -35.1, lon: 149.2, ground_speed: 440, on_ground: false, tracked_by: "XX-FAR_CTR", coupled: true
      };
      await post("/fdr/batch", extender, flight({
        ...plan, ...state, controlling_cid: extender.cid, controlling_callsign: extender.callsign, current_sector: "INA"
      }));

      const sync = async (query: string) => (await app.inject({
        method: "GET",
        url: `/api/v1/fdr/sync?controller_cid=${extender.cid}&controller_callsign=${extender.callsign}&server=live${query}`,
        remoteAddress
      })).json() as Array<Record<string, unknown>>;

      const [slim] = await sync("&view=state");
      expect(slim).toMatchObject({
        ...state, callsign: "QFA1", controlling_cid: extender.cid, controlling_callsign: extender.callsign, current_sector: "INA"
      });
      expect(slim?.last_seen_at).toBeTruthy();
      for (const key of Object.keys(plan)) expect(slim, key).not.toHaveProperty(key);

      // Unchanged for a plugin that does not ask: everything but the route's waypoints.
      const { route_points: _waypoints, ...planWithoutWaypoints } = plan;
      const [full] = await sync("");
      expect(full).toMatchObject({ ...planWithoutWaypoints, ...state, callsign: "QFA1" });
      expect(full).not.toHaveProperty("route_points");
      // And an unknown view is the full one, not an error.
      expect((await sync("&view=other"))[0]).toMatchObject(planWithoutWaypoints);

      expect(JSON.stringify(slim).length).toBeLessThan(JSON.stringify(full).length * 0.6);
    });

    it("shares one flight list, compressed for those who ask, and never one from before a change", async () => {
      const url = `/api/v1/fdr/sync?controller_cid=${extender.cid}&controller_callsign=${extender.callsign}&server=live&view=state`;
      const read = (headers: Record<string, string> = {}) => app.inject({ method: "GET", url, remoteAddress, headers });
      await post("/fdr/batch", extender, flight({ label_op_data: "ONE", controlling_cid: extender.cid, controlling_callsign: extender.callsign }));

      const plain = await read();
      const packed = await read({ "accept-encoding": "gzip, deflate" });
      expect(plain.headers["content-encoding"]).toBeUndefined();
      expect(packed.headers["content-encoding"]).toBe("gzip");
      expect(packed.headers.vary).toContain("Accept-Encoding");
      expect(gunzipSync(packed.rawPayload).toString()).toBe(plain.body);
      expect(plain.json()[0].label_op_data).toBe("ONE");

      // Straight after each kind of change, well inside the second the list is shared for.
      await post("/fdr/batch", extender, flight({ label_op_data: "TWO", controlling_cid: extender.cid, controlling_callsign: extender.callsign }));
      expect((await read()).json()[0].label_op_data).toBe("TWO");
      expect((await post("/fdr/QFA1/cancel", extender)).statusCode).toBe(200);
      expect((await read()).json()).toEqual([]);
    });

    it("takes a compressed batch, and says that it does", async () => {
      const payload = gzipSync(JSON.stringify(body(extender, flight({ label_op_data: "PACKED" }))));
      const response = await app.inject({
        method: "POST", url: "/api/v1/fdr/batch", payload, remoteAddress,
        headers: { "content-type": "application/json", "content-encoding": "gzip" }
      });
      expect(response.statusCode).toBe(200);
      expect(response.headers["accept-encoding"]).toBe("gzip");
      expect((await get("/fdr/QFA1", extender)).json().label_op_data).toBe("PACKED");
    });

    it("announces a changed label, and tells only the map when an aircraft has just moved", async () => {
      const { addClient, startEventListener, stopEventListener } = await import("./events.js");
      await startEventListener({ error: () => undefined });
      const heard: Record<string, string[]> = { map: [], plugin: [], older: [] };
      const listen = (name: string, view: "map" | "plugin" | null) => addClient({
        server: "live", ip: name, view, end: () => undefined,
        write: chunk => { heard[name]!.push(/event: (\w+)/.exec(chunk)![1]! + (chunk.includes('"repeat":true') ? " again" : "")); }
      });
      const stop = [listen("map", "map"), listen("plugin", "plugin"), listen("older", null)];
      const wait = (ms: number) => new Promise(done => setTimeout(done, ms));
      try {
        await post("/fdr/batch", extender, flight({ label_op_data: "A", lat: -33, lon: 151 }));
        // Past the gap between signals, and the repeat.
        await wait(7_000);
        for (const name of Object.keys(heard)) heard[name] = [];

        await post("/fdr/batch", extender, flight({ label_op_data: "A", lat: -34, lon: 150 }));
        await wait(300);
        expect(heard).toEqual({ map: ["positions"], plugin: [], older: [] });

        await wait(1_000);
        await post("/fdr/batch", extender, flight({ label_op_data: "B", lat: -34, lon: 150 }));
        await wait(3_800);
        expect(heard.plugin).toEqual(["fdr"]);
        expect(heard.older).toEqual(["fdr", "fdr again"]);
        expect(heard.map!.sort()).toEqual(["fdr", "positions", "positions"]);
      } finally {
        for (const remove of stop) remove();
        await stopEventListener();
      }
    }, 20_000);

    it("keeps a route's times when a push leaves them out, unless the tracking controller states them", async () => {
      const ato = "2026-11-27T10:00:00Z", est = "2026-11-27T10:20:00Z";
      const timed = [{ n: "YSSY", lat: -33.9461, lon: 151.1772, ato }, { n: "RIVET", lat: -34.1, lon: 150.6, est, hold: 600 }, { n: "YMML", lat: -37.6733, lon: 144.8433 }];
      const bare = timed.map(({ n, lat, lon }) => ({ n, lat, lon }));
      const routes = async () => (await app.inject({ method: "GET", url: "/api/v1/map/routes?server=live" })).json()[0].route_points;

      await post("/fdr/batch", extender, flight({ route_points: timed, route_next_index: 1 }));
      // A client that never saw them: all kept.
      await post("/fdr/batch", extender, flight({ route_points: bare }));
      expect(await routes()).toEqual(timed);
      const [row] = (await app.inject({ method: "GET", url: "/api/v1/map/aircraft?server=live" })).json();
      expect(row).toMatchObject({ next_waypoint: "RIVET", route_times: [{ n: "YSSY", ato, est: null, hold: null }, { n: "RIVET", ato: null, est, hold: 600 }] });

      // Stated by the tracking controller: the estimate and hold are cleared, the time over is not.
      await post("/fdr/batch", extender, flight({ route_points: bare, route_times_known: true }));
      expect(await routes()).toEqual([{ ...bare[0], ato }, bare[1], bare[2]]);
      expect((await record()).route_times_known).toBeUndefined();
    });
  });

  describe("arrival lists", () => {
    const departed = "2026-11-23T04:00:00Z";
    const inbound = (who: Identity, callsign: string, extra: Record<string, unknown> = {}) => post("/fdr/batch", who, {
      flights: [{ callsign, des_airport: "YSSY", state: "STATE_UNCONTROLLED", atd: departed, controlling_cid: null, controlling_callsign: null, ...extra }]
    });
    const list = async (who: Identity = extender) => (await get("/arrivals/YSSY", who)).json();
    const callsigns = async (who: Identity = extender) =>
      ((await list(who)).flights as Array<{ callsign: string; seq_index: number }>).map(f => `${f.callsign}:${f.seq_index}`);
    const move = (who: Identity, callsign: string, seq_index: number) =>
      post("/arrivals/YSSY/sequence", who, { callsign, seq_index });

    it("lists every departed flight inbound, with its landing time, type and global ops", async () => {
      await inbound(extender, "QFA1", { eta: "2026-11-23T05:20:00Z", aircraft_type: "A320", aircraft_wake: "M", global_op_data: "STAR RIVET" });
      await inbound(extender, "NOTYET", { atd: undefined });
      await inbound(extender, "DONE1", { state: "STATE_FINISHED" });
      await post("/fdr/batch", extender, { flights: [{ callsign: "OUT1", des_airport: "YMML", state: "STATE_UNCONTROLLED", atd: departed }] });

      expect((await list()).flights).toEqual([{
        callsign: "QFA1", seq_index: -1, eta: "2026-11-23T05:20:00Z", aircraft_type: "A320", aircraft_wake: "M", global_op_data: "STAR RIVET"
      }]);
    });

    it("keeps the order controllers drag flights into", async () => {
      await inbound(extender, "AAA1", { eta: "2026-11-23T05:30:00Z" });
      await inbound(extender, "BBB2", { eta: "2026-11-23T05:10:00Z" });
      await inbound(extender, "CCC3", { eta: "2026-11-23T05:20:00Z" });
      // Unsequenced, by landing time.
      expect(await callsigns()).toEqual(["BBB2:-1", "CCC3:-1", "AAA1:-1"]);

      expect((await move(extender, "AAA1", 0)).statusCode).toBe(200);
      expect((await move(extender, "BBB2", 5)).statusCode).toBe(200);
      // Dropped at the bottom: everything else shifts up one.
      await move(third, "CCC3", 0);
      expect(await callsigns()).toEqual(["BBB2:2", "AAA1:1", "CCC3:0"]);

      // Back above the bar, and the rest closes up.
      await move(extender, "AAA1", -1);
      expect(await callsigns(third)).toEqual(["AAA1:-1", "BBB2:1", "CCC3:0"]);

      // A flight that completes leaves the list, and the indices stay contiguous.
      await inbound(extender, "CCC3", { state: "STATE_FINISHED" });
      expect(await callsigns()).toEqual(["AAA1:-1", "BBB2:0"]);
      expect((await move(extender, "CCC3", 0)).statusCode).toBe(404);
    });

    it("lets anyone reorder until the airport's FMP is online, then only the FMP", async () => {
      const flow: Identity = { cid: 1000005, callsign: "SY_FMP" };
      await inbound(extender, "QFA1");
      expect((await list()).fmp).toEqual({ position: "SY_FMP", online: false, callsign: null });
      expect((await list()).can_move).toBe(true);
      expect((await move(third, "QFA1", 0)).statusCode).toBe(200);

      // Any call puts the FMP on plugin_clients.
      await get("/arrivals/YSSY", flow);
      expect((await list()).fmp).toEqual({ position: "SY_FMP", online: true, callsign: "SY_FMP" });
      expect((await list()).can_move).toBe(false);
      const refused = await move(third, "QFA1", -1);
      expect(refused.statusCode).toBe(403);
      expect(refused.json().message).toContain("SY_FMP");
      expect((await list(flow)).can_move).toBe(true);
      expect((await move(flow, "QFA1", -1)).statusCode).toBe(200);

      // Another airport's FMP changes nothing here.
      await db.query("UPDATE plugin_clients SET last_seen_at=now()-interval '1 minute' WHERE controller_cid=$1", [flow.cid]);
      await get("/arrivals/YSSY", { cid: 1000006, callsign: "ML_FMP" });
      expect((await list()).can_move).toBe(true);

      // plugin_clients is not truncated between tests: no flow position left behind for the others.
      await db.query("DELETE FROM plugin_clients WHERE controller_callsign LIKE '%\\_FMP'");
    });

    it("counts the controllers with each list open", async () => {
      const viewing = async (who: Identity, airports: string[]) =>
        (await post("/arrivals/viewing", who, { airports })).json().viewers;
      expect(await viewing(extender, ["YSSY", "ymml"])).toEqual({ YSSY: 1, YMML: 1 });
      expect(await viewing(third, ["YSSY"])).toEqual({ YSSY: 2 });
      expect((await list()).viewers).toBe(2);
      expect((await list()).viewer_callsigns).toEqual([extender.callsign, third.callsign].sort());

      // Closed: no longer counted.
      expect(await viewing(extender, ["YMML"])).toEqual({ YMML: 1 });
      expect((await list()).viewers).toBe(1);

      // Gone quiet: not counted either.
      await db.query("UPDATE arrival_list_viewers SET last_seen_at=now()-interval '1 minute' WHERE controller_cid=$1", [third.cid]);
      expect((await list()).viewers).toBe(0);
    });
  });

  it("sweeps a controller who stopped calling and hands their sector to the group above it", async () => {
    await post("/sectors/GRP/claim", primary, { exclude: ["INA"] });
    await post("/sectors/INA/claim", extender);
    await goQuiet(extender);
    await runMaintenance();
    expect(await mine(primary)).toEqual(["GRP", "INA", "OUT"]);
  });

  describe("tags when airspace changes hands without a handover", () => {
    // Two controllers on the same position one after the other. GRP's own position is GRP + INA
    // (what the plugin sends as position_sectors); OUT and FAR are extensions.
    const before: Identity = { cid: 1000005, callsign: "XX-GRP_CTR" };
    const after: Identity = { cid: 1000006, callsign: "XX-GRP_CTR" };
    const push = (who: Identity, callsign: string, sector: string) => post("/fdr/batch", who, {
      flights: [{ callsign, controlling_cid: who.cid, controlling_callsign: who.callsign, current_sector: sector, state: "STATE_CONTROLLED" }]
    });
    const holder = async (callsign: string) => (await get(`/fdr/${callsign}`, third)).json().controlling_cid;
    const logOn = (who: Identity) => post("/sectors/resume", who, { position_sectors: ["GRP", "INA"] });

    beforeEach(async () => {
      await post("/sectors/GRP/claim", before);
      await post("/sectors/FAR/claim", before);
      await push(before, "QFA1", "INA");
      await push(before, "QFA2", "FAR");
    });

    it("hands the position and its tags to the next controller of the callsign inside the window, and nothing they extended into", async () => {
      await goQuiet(before, 30);
      const resumed = (await logOn(after)).json();
      expect(resumed.resumed.sort()).toEqual(["GRP", "INA"]);
      expect(resumed.flights).toEqual(["QFA1"]);
      expect(await mine(after)).toEqual(["GRP", "INA"]);
      expect(await mine(before)).toEqual(["FAR", "OUT"]);
      expect(await holder("QFA2")).toBe(before.cid);
    });

    it("does the same after a deliberate disconnect", async () => {
      await post("/sectors/release-all", before);
      expect(await holder("QFA1")).toBeNull();
      const resumed = (await logOn(after)).json();
      expect(resumed.resumed.sort()).toEqual(["GRP", "INA"]);
      expect(resumed.flights).toEqual(["QFA1"]);
      expect(await holder("QFA2")).toBeNull();
    });

    it("hands nothing over after the window: the position is claimed and its tags go to nobody", async () => {
      await goQuiet(before, 180);
      expect((await logOn(after)).json().resumed).toEqual([]);
      expect((await post("/sectors/GRP/claim", after)).statusCode).toBe(201);
      expect(await holder("QFA1")).toBeNull();
      expect(await holder("QFA2")).toBe(before.cid);
    });

    it("leaves tags with nobody when another callsign claims a dropped controller's sector", async () => {
      await goQuiet(before, 30);
      expect((await post("/sectors/FAR/claim", third, { take_dropped: true })).statusCode).toBe(201);
      expect(await holder("QFA2")).toBeNull();
      expect(await holder("QFA1")).toBe(before.cid);
    });

    it("leaves tags with nobody when the sweep gives the sectors to the group above", async () => {
      await db.query("TRUNCATE sector_ownerships, flight_data_records");
      await post("/sectors/GRP/claim", primary, { exclude: ["INA"] });
      await post("/sectors/INA/claim", extender);
      await push(extender, "QFA1", "INA");
      await goQuiet(extender);
      await runMaintenance();
      expect(await mine(primary)).toEqual(["GRP", "INA", "OUT"]);
      expect(await holder("QFA1")).toBeNull();
    });
  });

  // PUT /vatsim/atis/:icao is a public route: the vatSys ATIS plugin sends no pluginAuth identity,
  // so these requests are built by hand rather than with post() and get().
  describe("the ATIS a vatSys ATIS plugin publishes", () => {
    const sydney = {
      icao: "YSSY", callsign: "YSSY_ATIS", atis_letter: "N", type: "atis", frequency: "126.250",
      issued: "2026-11-12T09:14:00Z",
      content: { "RWY": "34L FOR ARRS, RWY 34R FOR DEPS", "WIND": "320/15-25", "QNH": "1013" },
      changed: ["QNH", "WIND"],
      controller: { callsign: "SY_TWR", cid: "1234567" },
      client: { name: "vatSys ATIS Plugin", version: "4.3" }
    };
    const put = (icao: string, atis: Record<string, unknown> = sydney) =>
      app.inject({ method: "PUT", url: `/api/v1/vatsim/atis/${icao}`, payload: atis });
    // No trailing slash when every airport is wanted: Fastify matches these as two distinct routes.
    const published = (icao?: string) =>
      app.inject({ method: "GET", url: icao ? `/api/v1/vatsim/atis/${icao}` : "/api/v1/vatsim/atis" });

    it("creates the airport's record, and replaces it when the same body comes again", async () => {
      expect((await put("YSSY")).statusCode).toBe(201);
      const again = await put("YSSY");
      expect(again.statusCode).toBe(200);
      expect(again.json()).toMatchObject({ icao: "YSSY", atis_letter: "N", issued: "120914" });
      expect((await published()).json()).toHaveLength(1);
    });

    it("serves the sections in editor order and the change list in it too", async () => {
      await put("YSSY");
      const atis = (await published("yssy")).json();
      expect(Object.keys(atis.content))
        .toEqual(["APCH", "RWY", "SFC COND", "OPR INFO", "WIND", "VIS", "WX", "CLD", "TMP", "QNH", "SIGWX"]);
      expect(atis.content.RWY).toBe("34L FOR ARRS, RWY 34R FOR DEPS");
      expect(atis.content.APCH).toBeNull();
      expect(atis.changed).toEqual(["WIND", "QNH"]);
    });

    it("tells the publisher who it recorded, and tells nobody else", async () => {
      const answer = (await put("YSSY")).json();
      expect(answer.controller).toEqual({ callsign: "SY_TWR", cid: 1234567 });
      expect(answer.client).toEqual({ name: "vatSys ATIS Plugin", version: "4.3" });
      // The broadcast is public; the controller behind it and the build they run are not.
      const read = (await published()).json()[0];
      expect(read).not.toHaveProperty("controller");
      expect(read).not.toHaveProperty("client");
    });

    it("keeps a zulu broadcast's text as its content", async () => {
      await put("YSCB", {
        ...sydney, icao: "YSCB", callsign: "YSCB_ATIS", atis_letter: "Z", type: "zulu",
        content: "CANBERRA TOWER IS CLOSED ... CONTACT CANBERRA APPROACH ON 124.500 ...", changed: []
      });
      expect((await published("YSCB")).json().content).toBe("CANBERRA TOWER IS CLOSED ... CONTACT CANBERRA APPROACH ON 124.500 ...");
    });

    it("refuses a body that contradicts its URL, or carries no letter, and stores neither", async () => {
      expect((await put("YMML")).statusCode).toBe(422);
      expect((await put("YSSY", { ...sydney, atis_letter: "" })).statusCode).toBe(422);
      expect((await published()).json()).toEqual([]);
    });

    it("expires an ATIS nobody has published again, and keeps a re-published one", async () => {
      await put("YSSY");
      await db.query("UPDATE network_atis SET received_at=now()-interval '91 minutes'");
      await runMaintenance();
      expect((await published()).json()).toEqual([]);
      // Re-publishing is what keeps it alive: the same body again resets the clock.
      await put("YSSY");
      await runMaintenance();
      expect((await published()).json()).toHaveLength(1);
    });

    it("is drawn on the map at its airport, letter, sections and all", async () => {
      await put("YSSY");
      const markers = (await app.inject({ method: "GET", url: "/api/v1/map/atis?server=live" })).json();
      expect(markers).toHaveLength(1);
      expect(markers[0]).toMatchObject({
        icao: "YSSY", atis_letter: "N", type: "atis", frequency: "126.250", issued: "120914",
        changed: ["WIND", "QNH"], lat: -33.94, lon: 151.18
      });
      expect(markers[0].content.QNH).toBe("1013");
    });

    it("shares the map with the vatSys ATIS pushed for an airport that has none published", async () => {
      // What an OzServer controller's own vatSys pushes (POST /atis), for an airport with no
      // published ATIS: same shape on the map, frequency converted out of its FSD form.
      await post("/atis", primary, { icao: "YBBN", atis_letter: "C", frequency: 32500, content: { QNH: "1012", MODE: "01" } });
      await put("YSSY");
      const markers = (await app.inject({ method: "GET", url: "/api/v1/map/atis?server=live" })).json();
      expect(markers.map((marker: { icao: string }) => marker.icao).sort()).toEqual(["YBBN", "YSSY"]);
      const brisbane = markers.find((marker: { icao: string }) => marker.icao === "YBBN");
      expect(brisbane).toMatchObject({ atis_letter: "C", frequency: "132.500", changed: [] });
      expect(brisbane.content).not.toHaveProperty("MODE");
      expect(brisbane.content.QNH).toBe("1012");
    });

    it("cannot be withdrawn - time is the only thing that takes one down", async () => {
      await put("YSSY");
      expect((await app.inject({ method: "DELETE", url: "/api/v1/vatsim/atis/YSSY" })).statusCode).toBe(404);
      expect((await published("YSSY")).json()).toMatchObject({ icao: "YSSY" });
    });
  });

  describe("console messages", () => {
    const send = (payload: Record<string, unknown>, token: string | null = consoleToken) => app.inject({
      method: "POST", url: "/api/v1/admin/messages", payload: { sent_by: "Dev", ...payload },
      headers: token ? { authorization: `Bearer ${token}` } : {}
    });
    const sent = async () => (await app.inject({
      method: "GET", url: "/api/v1/admin/messages", headers: { authorization: `Bearer ${consoleToken}` }
    })).json() as Array<{ id: number; receipts: Array<{ callsign: string; read_at: string | null }>; replies: Array<{ callsign: string; body: string }> }>;
    const waiting = async (who: Identity) => (await get("/messages", who)).json() as Array<{ id: number; title: string }>;

    beforeEach(async () => {
      await db.query("TRUNCATE developer_messages CASCADE");
    });

    it("is closed to anyone without the console token", async () => {
      expect((await send({ title: "Hi", body: "There" }, null)).statusCode).toBe(401);
      expect((await send({ title: "Hi", body: "There" }, "wrong-token-wrong-token-wrong")).statusCode).toBe(401);
      expect((await app.inject({ method: "GET", url: "/api/v1/admin/messages" })).statusCode).toBe(401);
    });

    it("reaches everyone a broadcast is for, once each, and records who read it", async () => {
      const { id } = (await send({ title: "Notice", body: "Restart vatSys", server: "live" })).json();
      expect((await waiting(primary)).map(m => m.id)).toEqual([id]);
      expect((await waiting({ ...third, server: "sb1" }))).toEqual([]);

      expect((await post(`/messages/${id}/read`, primary)).statusCode).toBe(204);
      expect(await waiting(primary)).toEqual([]);
      expect((await waiting(extender)).map(m => m.id)).toEqual([id]);

      const [message] = await sent();
      expect(message?.receipts.map(r => [r.callsign, r.read_at !== null]).sort())
        .toEqual([["XX-FAR_CTR", false], ["XX-GRP_CTR", true]]);
    });

    it("goes only to the callsigns it is addressed to, and needs no title", async () => {
      expect((await send({ body: "Only GRP and OTH", callsigns: ["xx-grp_ctr", "XX-OTH_CTR"] })).statusCode).toBe(201);
      expect(await waiting(primary)).toEqual([expect.objectContaining({ title: "" })]);
      expect(await waiting(third)).toHaveLength(1);
      expect(await waiting(extender)).toEqual([]);
    });

    it("lists the controllers connected now, for the console to address", async () => {
      // On SweatBox 1 only. Not one of the shared identities: plugin_clients is not truncated
      // between tests, and those have all just called on live.
      const training: Identity = { cid: 1000011, callsign: "XX-SBX_CTR", server: "sb1" };
      await get("/messages", primary);
      await get("/messages", training);
      const clients = async (server: string) => (await app.inject({
        method: "GET", url: `/api/v1/admin/clients?server=${server}`, headers: { authorization: `Bearer ${consoleToken}` }
      })).json() as Array<{ callsign: string; server: string }>;
      expect((await clients("live")).map(c => c.callsign)).toContain("XX-GRP_CTR");
      expect((await clients("live")).map(c => c.callsign)).not.toContain("XX-SBX_CTR");
      expect((await clients("all")).map(c => c.callsign)).toEqual(expect.arrayContaining(["XX-GRP_CTR", "XX-SBX_CTR"]));
    });

    it("takes a reply only when the sender asked for one", async () => {
      const closed = (await send({ title: "FYI", body: "No answer needed", allow_reply: false })).json().id;
      const open = (await send({ title: "Question", body: "Seen this?" })).json().id;
      expect((await post(`/messages/${closed}/reply`, primary, { body: "ok" })).statusCode).toBe(403);
      expect((await post(`/messages/${open}/reply`, primary, { body: "Yes, at 0630" })).statusCode).toBe(201);

      const question = (await sent()).find(m => m.id === open);
      expect(question?.replies).toMatchObject([{ callsign: "XX-GRP_CTR", body: "Yes, at 0630" }]);
      // Answering it is reading it.
      expect(await waiting(primary)).toEqual([expect.objectContaining({ id: closed })]);
    });

    it("stops reaching anyone once withdrawn", async () => {
      const { id } = (await send({ title: "Oops", body: "Wrong channel" })).json();
      expect((await app.inject({
        method: "POST", url: `/api/v1/admin/messages/${id}/withdraw`, headers: { authorization: `Bearer ${consoleToken}` }
      })).statusCode).toBe(204);
      expect(await waiting(primary)).toEqual([]);
    });
  });

  describe("controllers connected without the plugin", () => {
    // Never calls the API itself: only seen in other controllers' reports.
    const outsider = "XX-EXT_CTR";
    const report = (who: Identity, controllers: Array<Record<string, unknown>>) =>
      post("/network/controllers", who, { controllers });
    const controlled = async (who: Identity) =>
      ((await get("/sectors/sync", who)).json().controlled as Array<{ name: string; owner: { callsign: string; external?: boolean } }>);

    // Marks a controller as running the plugin right now. Written directly: the heartbeat in app.ts
    // records a client at most every two seconds, so a call made here may not.
    const present = (who: Identity) => db.query(
      `INSERT INTO plugin_clients (controller_cid,controller_callsign,server,last_seen_at) VALUES ($1,$2,$3,now())
       ON CONFLICT (server,controller_callsign,controller_cid) DO UPDATE SET last_seen_at=now()`,
      [who.cid, who.callsign, who.server ?? "live"]);

    // The sector a plugin user is logged on as is never held against them, and plugin_clients is
    // not truncated between tests: the earlier ones leave controllers logged on as GRP, INA and FAR
    // under several CIDs. Each test starts with everyone gone, so those are free for the outsider.
    beforeEach(async () => {
      await db.query("UPDATE plugin_clients SET last_seen_at=now()-interval '1 minute'");
    });

    afterEach(async () => {
      await db.query("TRUNCATE network_controllers");
      (await import("./external-control.js")).invalidateExternalHoldings("live");
    });

    it("holds what their information lines and their frequencies say they work", async () => {
      expect((await report(third, [{ callsign: outsider, frequencies: ["128.400"], sectors: [], atis: ["Extending INA"] }])).statusCode).toBe(204);
      const held = await controlled(primary);
      expect(held.filter(row => row.owner.external).map(row => row.name).sort()).toEqual(["FAR", "INA"]);
      expect(held.find(row => row.name === "INA")?.owner).toMatchObject({ callsign: outsider, external: true });
    });

    it("matches a frequency with the sector they name, not another one that shares it", async () => {
      const external = async (atis: string[]) => {
        await report(third, [{ callsign: outsider, frequencies: ["133.150", "128.400"], sectors: [], atis }]);
        (await import("./external-control.js")).invalidateExternalHoldings("live");
        return (await controlled(primary)).filter(row => row.owner.external).map(row => row.name).sort();
      };
      // 128.400 is not GUN's, so it is still looked up by itself.
      expect(await external(["Extending INA and GUN 133.15"])).toEqual(["FAR", "GUN", "INA"]);
      expect(await external(["Extending Gundagai 133.15"])).toEqual(["FAR", "GUN"]);
      expect(await external(["Extending GUN 133.15 and COL 133.15"])).toEqual(["COL", "FAR", "GUN"]);
    });

    it("holds every subsector of a group they extend onto, except one someone else is working", async () => {
      // Nobody is logged on as GRP (see the next test).
      await db.query("UPDATE plugin_clients SET last_seen_at=now()-interval '1 minute' WHERE controller_cid=$1", [primary.cid]);
      await report(third, [{ callsign: outsider, frequencies: [], sectors: [], atis: ["Extending GRP"] }]);
      const external = async () => Object.fromEntries((await controlled(third))
        .filter(row => row.owner.external).map(row => [row.name, row.owner.callsign]));
      expect(await external()).toEqual({ GRP: outsider, INA: outsider, OUT: outsider });

      // Somebody else without the plugin, working INA, keeps it.
      await report(third, [
        { callsign: outsider, frequencies: [], sectors: [], atis: ["Extending GRP"] },
        { callsign: "XX-SUB_CTR", frequencies: [], sectors: ["INA"], atis: [] }
      ]);
      (await import("./external-control.js")).invalidateExternalHoldings("live");
      expect(await external()).toEqual({ GRP: outsider, INA: "XX-SUB_CTR", OUT: outsider });
    });

    it("never holds the sector a plugin user is logged on as against them, or anything by way of it", async () => {
      // ML-GUN_CTR still extending onto BLA when ML-BLA_CTR logged on.
      await present(primary);
      await report(third, [{ callsign: outsider, frequencies: [], sectors: [], atis: ["Extending GRP"] }]);
      expect((await controlled(primary)).filter(row => row.owner.external)).toEqual([]);
      expect((await post("/sectors/GRP/claim", primary)).statusCode).toBe(201);
      expect(await mine(primary)).toEqual(["GRP", "INA", "OUT"]);
    });

    it("frees a position for its controller on their plugin's very first call", async () => {
      await report(third, [{ callsign: outsider, frequencies: [], sectors: [], atis: ["Extending GRP"] }]);
      expect((await controlled(third)).filter(row => row.owner.external).map(row => row.name).sort()).toEqual(["GRP", "INA", "OUT"]);
      // Never seen before, and claiming at once: the holdings worked out a moment ago, before
      // anyone was logged on as GRP, must not be what the claim is judged against.
      const arriving: Identity = { cid: 1000012, callsign: primary.callsign };
      expect((await post("/sectors/GRP/claim", arriving)).statusCode).toBe(201);
      expect(await mine(arriving)).toEqual(["GRP", "INA", "OUT"]);
    });

    it("can be taken by a claim that says so", async () => {
      await report(third, [{ callsign: outsider, frequencies: ["128.400"], sectors: [], atis: ["Extending INA"] }]);
      expect((await post("/sectors/INA/claim", primary)).statusCode).toBe(409);
      expect((await post("/sectors/INA/claim", primary, { take_external: true })).statusCode).toBe(201);
      // Taken, it is a present owner's and no longer theirs.
      expect((await controlled(third)).filter(row => row.owner.external).map(row => row.name)).toEqual(["FAR"]);

      const commit = await post("/sectors/commit", third, { claim: ["FAR"] });
      expect(commit.json().result.conflicts).toMatchObject([{ sector: "FAR", owner: { callsign: outsider, external: true } }]);
      await post("/sectors/commit", third, { claim: ["FAR"], take_external: true });
      expect(await mine(third)).toEqual(["FAR"]);
    });

    it("stops counting a controller once the plugin that saw them leaves them out", async () => {
      const seen = { callsign: outsider, frequencies: ["128.400"], sectors: [], atis: [] };
      const other = { callsign: "XX-ELSE_CTR", frequencies: [], sectors: [], atis: [] };
      const held = async () => {
        (await import("./external-control.js")).invalidateExternalHoldings("live");
        return (await controlled(primary)).filter(row => row.owner.external).map(row => row.name);
      };
      await report(third, [seen, other]);
      // Left out of one report: not enough on its own.
      await db.query("UPDATE network_controllers SET last_seen_at=now()-interval '10 seconds' WHERE callsign=$1", [outsider]);
      await report(third, [other]);
      expect(await held()).toEqual(["FAR"]);
      // Left out for longer than a report interval: logged off, though still within the window a
      // report counts for.
      await db.query("UPDATE network_controllers SET last_seen_at=now()-interval '30 seconds' WHERE callsign=$1", [outsider]);
      await report(third, [other]);
      expect(await held()).toEqual([]);
      // Seen again: back.
      await report(third, [seen, other]);
      expect(await held()).toEqual(["FAR"]);
      // The same when they were the only controller that plugin could see: its reports go on, empty.
      await db.query("TRUNCATE network_controllers");
      await report(third, [seen]);
      expect(await held()).toEqual(["FAR"]);
      await db.query("UPDATE network_controllers SET last_seen_at=now()-interval '30 seconds' WHERE callsign=$1", [outsider]);
      await report(third, []);
      expect(await held()).toEqual([]);
    });

    it("reads nothing into a controller who could not be working this airspace", async () => {
      // A unit the dataset has no position in, whose information line happens to name a sector here.
      await report(third, [
        { callsign: "QQ_APP", frequencies: ["128.400"], sectors: [], atis: ["Covering INA and FAR"] },
        { callsign: outsider, frequencies: [], sectors: [], atis: ["Extending INA"] }
      ]);
      expect((await controlled(primary)).filter(row => row.owner.external).map(row => [row.name, row.owner.callsign]))
        .toEqual([["INA", outsider]]);
    });

    it("cuts a long name or information line to length instead of refusing the whole report", async () => {
      expect((await report(third, [
        { callsign: outsider, real_name: "N".repeat(200), frequencies: [], sectors: [], atis: [`Extending INA ${"x".repeat(600)}`] }
      ])).statusCode).toBe(204);
      expect((await controlled(primary)).filter(row => row.owner.external).map(row => row.name)).toEqual(["INA"]);
    });

    it("cannot be claimed or requested from them", async () => {
      await report(third, [{ callsign: outsider, frequencies: ["128.400"], sectors: [], atis: ["Extending INA"] }]);
      const claim = await post("/sectors/INA/claim", primary);
      expect(claim.statusCode).toBe(409);
      expect(claim.json().conflicts[0]).toMatchObject({ sector: "INA", owner: { callsign: outsider, external: true } });
      // As a conflict in the group around it too: a claim of GRP does not take INA off them.
      const group = await post("/sectors/GRP/claim", primary);
      expect(group.statusCode).toBe(409);
      expect(group.json().conflicts.map((c: { sector: string }) => c.sector)).toEqual(["INA"]);
      const request = await post("/sectors/FAR/request", primary);
      expect(request.statusCode).toBe(409);
      expect(request.json().message).toMatch(/not using the OzServer plugin/);
    });

    it("leaves alone a controller who runs the plugin, and a sector someone on OzServer holds", async () => {
      await post("/sectors/FAR/claim", extender);
      await report(third, [
        { callsign: primary.callsign, frequencies: [], sectors: ["INA"], atis: [] },
        { callsign: outsider, frequencies: ["128.400"], sectors: [], atis: [] }
      ]);
      await get("/sectors/sync", primary);
      expect((await controlled(third)).filter(row => row.owner.external)).toEqual([]);
    });

    it("never counts a plugin user who has left, or dropped, as working without it", async () => {
      // Left a minute ago (release-all), still in another plugin's vatSys list.
      const leaver: Identity = { cid: 1000010, callsign: "XX-INA_CTR" };
      await post("/sectors/release-all", leaver);
      await db.query("UPDATE plugin_clients SET last_seen_at=now()-interval '1 minute' WHERE controller_cid=$1", [leaver.cid]);
      // Dropped: still owning FAR, quiet for a minute.
      await post("/sectors/FAR/claim", extender);
      await goQuiet(extender);
      await db.query("UPDATE plugin_clients SET last_seen_at=now()-interval '1 minute' WHERE controller_cid=$1", [extender.cid]);
      await report(third, [
        { callsign: leaver.callsign, frequencies: [], sectors: ["INA"], atis: [] },
        { callsign: extender.callsign, frequencies: ["128.400"], sectors: ["FAR"], atis: [] }
      ]);
      expect((await controlled(third)).filter(row => row.owner.external)).toEqual([]);
    });
  });

  it("answers a fault of its own without saying what it was", async () => {
    await db.query("ALTER TABLE resume_snapshots RENAME TO resume_snapshots_away");
    try {
      const response = await post("/sectors/release-all", primary);
      expect(response.statusCode).toBe(500);
      expect(response.json()).toEqual({ message: "Internal server error." });
    } finally {
      await db.query("ALTER TABLE resume_snapshots_away RENAME TO resume_snapshots");
    }
  });

  it("refuses an identity or a number no column could hold, rather than failing on it", async () => {
    const tooBig = { cid: 99999999999, callsign: "XX-BIG_CTR" };
    expect((await get("/sectors/sync", tooBig)).statusCode).toBe(401);
    expect((await post("/sectors/GRP/claim", { cid: 1000013, callsign: "XX-NUL\u0000_CTR" })).statusCode).toBe(401);
    expect((await post("/fdr/batch", primary, { flights: [{ callsign: "QFA1", controlling_cid: 99999999999 }] })).statusCode).toBe(422);
    expect((await post("/atis", primary, { icao: "YSSY", atis_letter: "A", content: {}, frequency: 99999999999 })).statusCode).toBe(422);
  });

  it("serves the routes of every flight even when one record's next waypoint is not a number", async () => {
    await post("/fdr/batch", primary, { flights: [
      { callsign: "QFA1", route_points: [{ n: "TESAT", lat: -33.9, lon: 151.2 }], route_next_index: "soon" },
      { callsign: "QFA2", route_points: [{ n: "TESAT", lat: -33.9, lon: 151.2 }], route_next_index: 1 }
    ] });
    const response = await app.inject({ method: "GET", url: "/api/v1/map/routes?server=live" });
    expect(response.statusCode).toBe(200);
    expect(response.json().map((row: { callsign: string; route_next_index: number | null }) => [row.callsign, row.route_next_index]))
      .toEqual([["QFA1", null], ["QFA2", 1]]);
  });

  it("records frames over an event and serves them back without what is withheld", async () => {
    const { recordFrame } = await import("./records.js");
    await db.query("TRUNCATE record_events, record_frames");
    await db.query(
      `INSERT INTO record_events (id,name,start_time,end_time,airports) VALUES
         (21853,'Milk Run',now()-interval '1 hour',now()+interval '1 hour','{YSSY}'),
         (21900,'Next week',now()+interval '7 days',now()+interval '7 days 3 hours','{YBBN}'),
         (21700,'Never recorded',now()-interval '7 days',now()-interval '6 days 21 hours','{}')`);
    await post("/sectors/GRP/claim", primary);
    const push = (extra: Record<string, unknown> = {}) => post("/fdr/batch", primary, { flights: [{
      callsign: "QFA1", controlling_cid: primary.cid, controlling_callsign: primary.callsign, lat: -33.9, lon: 151.2, altitude: 12000,
      route: "TESAT DCT", remarks: "/V/ SECRET", cfl_upper: 240, des_airport: "YSSY",
      route_points: [{ n: "TESAT", lat: -33.9, lon: 151.2, est: "2026-11-30T08:00:00Z" }, { n: "YSSY", lat: -33.9, lon: 151.1 }], route_next_index: 0,
      ...extra
    }] });
    // Placed by hand at whole seconds in the past: frames are stamped now(), and two in one second
    // are one frame.
    const frame = async (secondsAgo: number) => {
      await recordFrame();
      await db.query("UPDATE record_frames SET at=date_trunc('second',now())-($1*interval '1 second') WHERE at >= now()-interval '5 seconds'", [secondsAgo]);
    };
    await push();
    await frame(60);
    await push({ lat: -33.8, altitude: 15000 });
    await frame(45);
    await push({ lat: -33.7, cfl_upper: 350 });
    await frame(30);

    const list = (await app.inject({ method: "GET", url: "/api/v1/records", remoteAddress })).json();
    expect(list.map((e: { id: number; status: string; frame_count: number }) => [e.id, e.status, e.frame_count]))
      .toEqual([[21900, "upcoming", 0], [21853, "recording", 3], [21700, "missing", 0]]);

    const event = (await app.inject({ method: "GET", url: "/api/v1/records/21853", remoteAddress })).json();
    expect(event.frames).toHaveLength(3);
    // By its name as well as its id.
    expect(event.slug).toMatch(/^\d\d[a-z]{3}\d\d-milk-run$/);
    expect((await app.inject({ method: "GET", url: `/api/v1/records/${event.slug}`, remoteAddress })).json().id).toBe(21853);
    expect((await app.inject({ method: "GET", url: `/api/v1/records/${event.slug}-9`, remoteAddress })).statusCode).toBe(404);
    const response = await app.inject({ method: "GET", remoteAddress,
      url: `/api/v1/records/21853/frames?from=${event.frames[0]}&to=${event.frames[2] + 1}` });
    expect(response.statusCode).toBe(200);
    expect(response.body).not.toContain("SECRET");
    expect(response.body).not.toContain(String(primary.cid));
    const { columns, frames, blobs } = response.json();
    const cell = (index: number, column: string) => frames[index].aircraft[0][columns.indexOf(column)];
    expect([0, 1, 2].map(i => cell(i, "lat"))).toEqual([-33.9, -33.8, -33.7]);
    // Moving alone stores nothing new; a new cleared level does, and the route never changed.
    expect(cell(1, "detail")).toBe(cell(0, "detail"));
    expect(cell(2, "detail")).not.toBe(cell(1, "detail"));
    expect(cell(2, "route")).toBe(cell(0, "route"));
    expect(frames[2].ops).toBe(frames[0].ops);
    expect(blobs[cell(2, "detail")]).toMatchObject({ cfl_upper: 350, route: "TESAT DCT", controlling_callsign: primary.callsign });
    expect(blobs[cell(0, "detail")].route_times).toEqual([{ n: "TESAT", ato: null, est: "2026-11-30T08:00:00Z", hold: null }]);
    expect(blobs[cell(0, "route")][0]).toEqual({ n: "TESAT", lat: -33.9, lon: 151.2 });
    expect(blobs[frames[0].ops].controllers[0]).toMatchObject({ callsign: primary.callsign, online: true });
    // Saved in full, whatever is served.
    expect((await db.query("SELECT 1 FROM record_blobs WHERE data->>'remarks'='/V/ SECRET'")).rowCount).toBeGreaterThan(0);

    for (const [url, code] of [["/records/99", 404], ["/records/abc", 404], ["/records/21853/frames", 422],
      ["/records/21853/frames?from=0&to=9999", 422]] as const) {
      expect((await app.inject({ method: "GET", url: `/api/v1${url}`, remoteAddress })).statusCode).toBe(code);
    }
  });

  it("keeps an event that has begun, and drops one cancelled before it began", async () => {
    const { syncEvents } = await import("./records.js");
    await db.query("TRUNCATE record_events");
    await db.query(
      `INSERT INTO record_events (id,name,start_time,end_time) VALUES
         (1,'Running',now()-interval '1 hour',now()+interval '1 hour'),
         (2,'Cancelled',now()+interval '1 day',now()+interval '2 days')`);
    const listed = { id: 3, type: "Event", name: "Listed", start_time: new Date(Date.now() + 86_400_000).toISOString(),
      end_time: new Date(Date.now() + 90_000_000).toISOString(), airports: [{ icao: "YSSY" }], organisers: [{ division: "PAC" }] };
    const realFetch = globalThis.fetch;
    const answer = (body: unknown, status = 200) => { globalThis.fetch = (async () => new Response(JSON.stringify(body), { status })) as typeof fetch; };
    const ids = async () => (await db.query("SELECT id FROM record_events ORDER BY id")).rows.map(row => row.id);
    try {
      answer({ data: [] });
      await syncEvents();
      answer({}, 500);
      expect(await syncEvents()).toBeNull();
      expect(await ids()).toEqual([1, 2]);
      answer({ data: [listed] });
      await syncEvents();
      expect(await ids()).toEqual([1, 3]);
      answer({ data: [{ ...listed, name: "Renamed" }] });
      await syncEvents();
      expect((await db.query("SELECT name FROM record_events WHERE id=3")).rows[0].name).toBe("Renamed");

      // New Zealand's and Mexico's events too, each read from its own division, and one division's
      // list never cancelling another's events.
      const nz = { ...listed, id: 4, name: "Christchurch Control", airports: [{ icao: "NZCH" }], organisers: [{ division: "NZ" }] };
      const asked: string[] = [];
      globalThis.fetch = (async (url: string) => {
        asked.push(String(url).split("/").at(-1)!);
        return new Response(JSON.stringify({ data: String(url).endsWith("/NZ") ? [nz] : String(url).endsWith("/PAC") ? [listed] : [] }));
      }) as typeof fetch;
      expect(await syncEvents()).toBe(2);
      expect(asked).toEqual(["PAC", "NZ", "MCO"]);
      expect(await ids()).toEqual([1, 3, 4]);
      const list = (await app.inject({ method: "GET", url: "/api/v1/records", remoteAddress })).json() as Array<{ id: number; regions: string[] }>;
      expect(list.map(e => [e.id, e.regions]).sort((a, b) => Number(a[0]) - Number(b[0]))).toEqual([[1, []], [3, ["australia"]], [4, ["new-zealand"]]]);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("records controller connections, counting a tag once it has been held a minute", async () => {
    const { recordSessions } = await import("./sessions.js");
    await db.query("TRUNCATE controller_sessions CASCADE");
    await db.query("DELETE FROM flight_data_records WHERE server='live'");
    await db.query("TRUNCATE record_events");
    const logon = new Date(Date.now() - 3_600_000).toISOString();
    const feed = [
      { cid: 1000001, callsign: "XX-GRP_CTR", facility: 6, rating: 5, logon_time: logon },
      // Not one of the dataset's sectors, and no plugin: not OzServer's to track.
      { cid: 1000009, callsign: "ZZ-NOT_CTR", facility: 6, rating: 3, logon_time: logon },
      // An observer.
      { cid: 1000002, callsign: "XX-FAR_CTR", facility: 0, rating: 2, logon_time: logon }
    ];
    await db.query(
      `INSERT INTO flight_data_records (callsign,server,controlling_callsign,data) VALUES
         ('QFA1','live','XX-GRP_CTR','{}'), ('QFA2','live',NULL,'{"tracked_by":"XX-GRP_CTR"}'),
         ('QFA3','live','XX-GRP_CTR','{"state":"STATE_FINISHED"}')`);
    await db.query(
      `INSERT INTO record_events (id,name,start_time,end_time) VALUES (77,'Overlapping Night',now()-interval '2 hours',now()+interval '1 hour')`);

    const start = Date.now();
    await recordSessions(feed, new Date(start));
    await recordSessions(feed, new Date(start + 30_000));
    // QFA2 handed away after half a minute: never counted.
    await db.query("DELETE FROM flight_data_records WHERE callsign='QFA2'");
    await recordSessions(feed, new Date(start + 61_000));
    await recordSessions(feed, new Date(start + 75_000));
    // QFA1 handed straight to XX-INA_CTR.
    await db.query("UPDATE flight_data_records SET controlling_callsign='XX-INA_CTR', last_seen_at=now() WHERE callsign='QFA1'");
    await recordSessions([...feed, { cid: 1000004, callsign: "XX-INA_CTR", facility: 6, rating: 4, logon_time: logon }], new Date(start + 80_000));
    expect((await db.query("SELECT handoffs_in FROM controller_sessions WHERE cid=1000004")).rows).toEqual([{ handoffs_in: 1 }]);

    // The test sectors are Australian, and XX-GRP_CTR has been calling as a plugin user all along.
    const rows = (await db.query("SELECT callsign,rating,division,tags_controlled,peak_tags,plugin,handoffs_out FROM controller_sessions WHERE cid=1000001")).rows;
    expect(rows).toEqual([{ callsign: "XX-GRP_CTR", rating: 5, division: "VATPAC", tags_controlled: 1, peak_tags: 2, plugin: true, handoffs_out: 1 }]);

    // A reconnect is a connection of its own.
    await recordSessions([{ ...feed[0]!, logon_time: new Date(start).toISOString() }], new Date(start + 90_000));
    expect((await db.query("SELECT count(*)::int AS n FROM controller_sessions WHERE cid=1000001")).rows[0].n).toBe(2);

    const read = (cid: number, token?: string) => app.inject({
      method: "GET", url: `/api/v1/controller-sessions?cid=${cid}`, remoteAddress,
      headers: token ? { authorization: `Bearer ${token}` } : {}
    });
    expect((await read(1000001)).statusCode).toBe(401);
    expect((await read(1000001, "wrong-token-0123456789abcdef")).statusCode).toBe(401);
    expect((await read(1000009, consoleToken)).json()).toEqual([]);

    const sessions = (await read(1000001, consoleToken)).json();
    expect(sessions).toHaveLength(2);
    // Newest first: the reconnect, then the hour-long connection with its tag.
    const [latest, earlier] = sessions;
    expect(new Date(latest.logon_at).getTime()).toBeGreaterThan(new Date(earlier.logon_at).getTime());
    expect(earlier).toMatchObject({
      callsign: "XX-GRP_CTR", division: "VATPAC", facility_type: "ENR", rating: 5, plugin: true, tags_controlled: 1, peak_tags: 2,
      handoffs_out: 1, handoffs_in: 0,
      busiest_hour: { tags: 1 }, events: [{ id: 77, name: "Overlapping Night", tags: 1 }]
    });
    expect(earlier.events[0].slug).toMatch(/overlapping-night$/);

    // The homepage's figures: by region, positions only, except the two record holders, by CID and
    // first name once VATSIM has given one.
    await db.query("INSERT INTO controller_names (cid,name) VALUES (1000001,'Joshua Micallef') ON CONFLICT (cid) DO UPDATE SET name=EXCLUDED.name");
    const stats = (await app.inject({ method: "GET", url: "/api/v1/map/controller-stats", remoteAddress })).json();
    expect(stats.days).toBe(30);
    expect(stats.regions.australia.connections).toBe(3);
    // Three connections by two controllers, all enroute (_CTR).
    expect(stats.regions.australia.controllers).toBe(2);
    expect(stats.regions.australia.types).toMatchObject({ ADC: 0, TCU: 0 });
    expect(stats.regions.australia.types.ENR).toBe(stats.regions.australia.hours);
    expect(stats.regions["new-zealand"].types).toEqual({ ADC: 0, TCU: 0, ENR: 0 });
    expect(stats.regions.australia.top_positions[0].callsign).toBe("XX-GRP_CTR");
    expect(stats.regions.australia.longest).toMatchObject({ callsign: "XX-GRP_CTR", cid: 1000001, first_name: "Joshua" });
    expect(stats.regions.australia.most_tags).toMatchObject({ callsign: "XX-GRP_CTR", tags: 1, cid: 1000001, first_name: "Joshua" });
    expect(stats.regions["new-zealand"]).toMatchObject({ connections: 0, top_positions: [], longest: null, most_tags: null });
    // Nobody else: the other controller is only counted.
    expect(JSON.stringify(stats)).not.toContain("1000004");
    await db.query("DELETE FROM controller_names WHERE cid=1000001");
    await db.query("DELETE FROM flight_data_records WHERE server='live'");
  });

  it("serves each division's stats under the code the console gives it", async () => {
    const call = (method: "GET" | "PUT" | "POST" | "DELETE", url: string, payload?: unknown, token?: string) => app.inject({
      method, url, remoteAddress, payload: payload as Record<string, unknown> | undefined,
      headers: token ? { authorization: `Bearer ${token}` } : {}
    });

    expect((await call("GET", "/stats")).json().map((d: { code: string }) => d.code).sort()).toEqual(["MEX", "NZ", "PAC"]);
    const pac = await call("GET", "/stats/pac");
    expect(pac.statusCode).toBe(200);
    expect(pac.json().division).toMatchObject({ code: "PAC", name: "VATPAC", region: "australia", url: "/stats/PAC" });
    expect(pac.json().controllers.days).toBe(30);
    expect((await call("GET", "/stats/XX")).statusCode).toBe(404);

    // The connections the session test left: XX-GRP_CTR twice (CID 1000001), XX-INA_CTR once (1000004).
    const position = (await call("GET", "/stats/PAC/callsign/xx-grp_ctr")).json();
    expect(position).toMatchObject({ filter: { kind: "callsign", callsign: "XX-GRP_CTR" }, connections: 2, controllers: 1 });
    expect(position.sessions).toHaveLength(2);
    const enroute = (await call("GET", "/stats/pac/facility/ctr,fss")).json();
    expect(enroute).toMatchObject({ connections: 3, controllers: 2, types: { ADC: 0, TCU: 0 } });
    expect(enroute.sessions).toBeUndefined();
    expect((await call("GET", "/stats/PAC/facility/twr")).json().connections).toBe(0);
    // A controller's own figures, or everyone's, need one of the division's keys.
    expect((await call("GET", "/stats/PAC/cid/1000004")).statusCode).toBe(401);
    expect((await call("GET", "/stats/PAC/all-controllers")).statusCode).toBe(401);
    expect((await call("POST", "/api/v1/admin/divisions/australia/tokens", { label: "VATPAC Ops" })).statusCode).toBe(401);
    expect((await call("POST", "/api/v1/admin/divisions/australia/tokens", { label: "" }, consoleToken)).statusCode).toBe(400);
    const made = await call("POST", "/api/v1/admin/divisions/australia/tokens", { label: "VATPAC Ops" }, consoleToken);
    expect(made.statusCode).toBe(201);
    const key = made.json().token as string;
    expect(key).toMatch(/^ozs_pac_[0-9a-f]{48}$/);
    expect(made.json().prefix).toBe(key.slice(0, 12));
    // Listed by label and prefix, never the key.
    const listed = (await call("GET", "/api/v1/admin/divisions", undefined, consoleToken)).json()
      .find((d: { region: string }) => d.region === "australia");
    expect(listed.tokens).toEqual([expect.objectContaining({ label: "VATPAC Ops", prefix: key.slice(0, 12), last_used_at: null })]);
    expect(JSON.stringify(listed)).not.toContain(key);
    // Its own division only.
    expect((await call("GET", "/stats/NZ/cid/1000004", undefined, key)).statusCode).toBe(401);

    const controller = (await call("GET", "/stats/PAC/cid/1000004", undefined, key)).json();
    expect(controller).toMatchObject({ connections: 1, positions: [{ callsign: "XX-INA_CTR" }] });
    expect(controller.sessions[0]).toMatchObject({ cid: 1000004, callsign: "XX-INA_CTR" });
    const everyone = (await call("GET", "/stats/PAC/all-controllers?days=7", undefined, key)).json();
    expect(everyone.all_controllers.map((c: { cid: number }) => c.cid).sort()).toEqual([1000001, 1000004]);
    // The weekly roundup: behind the key as well, ranked, and no record without an earlier connection to beat.
    expect((await call("GET", "/stats/PAC/roundup?days=7")).statusCode).toBe(401);
    const week = (await call("GET", "/stats/PAC/roundup?days=7", undefined, key)).json();
    expect(week.filter).toEqual({ kind: "roundup" });
    expect(week.total).toMatchObject({ sessions: 3, controllers: 2 });
    expect(week.total.average_minutes).toBe(Math.round(week.total.minutes / 3));
    expect(week.top_controllers.map((c: { cid: number }) => c.cid).sort()).toEqual([1000001, 1000004]);
    expect(week.top_positions.find((p: { callsign: string }) => p.callsign === "XX-GRP_CTR").sessions).toBe(2);
    expect(week.top_sessions[0].minutes).toBeGreaterThanOrEqual(week.top_sessions.at(-1).minutes);
    expect(week.top_sessions.every((s: { record: boolean }) => !s.record)).toBe(true);
    expect(week.previous_record_minutes).toBeNull();
    // All enroute, the tag held on XX-GRP_CTR, the whole week on one Sydney day or two.
    expect(week.types).toEqual({ ADC: 0, TCU: 0, ENR: week.total.minutes });
    expect(week.most_tags).toMatchObject({ cid: 1000001, callsign: "XX-GRP_CTR", count: 1 });
    expect(week.peak_tags).toMatchObject({ cid: 1000001, count: 2 });
    // XX-GRP_CTR's two connections are one controller; XX-INA_CTR's overlaps them: two at once.
    expect(week.peak_online.count).toBe(2);
    expect(Date.parse(week.peak_online.at)).toBeGreaterThan(Date.now() - 86_400_000);
    expect(week.busiest_day.date).toMatch(/^\d{4}-\d\d-\d\d$/);
    // A week on, the longest of these is the one to beat.
    const ahead = (ms: number) => new Date(Date.now() + ms).toISOString();
    const later = (await call("GET", `/stats/PAC/roundup?from=${ahead(3_600_000)}&to=${ahead(86_400_000)}`, undefined, key)).json();
    expect(later).toMatchObject({ total: { sessions: 0, minutes: 0, average_minutes: 0 }, top_sessions: [] });
    expect(later.previous_record_minutes).toBe(week.top_sessions[0].minutes);
    // Another division's figures leave these out; a period before they connected has none.
    expect((await call("GET", "/stats/NZ/cid/1000001", undefined, consoleToken)).json().connections).toBe(0);
    expect((await call("GET", "/stats/PAC/cid/1000001?from=2020-01-01&to=2020-02-01", undefined, key)).json().connections).toBe(0);
    for (const bad of ["/stats/PAC/cid/abc", "/stats/PAC/all-controllers?days=0", "/stats/PAC/facility/c!r",
      "/stats/PAC/all-controllers?from=2026-02-01&to=2026-01-01"]) {
      expect((await call("GET", bad, undefined, key)).statusCode, bad).toBe(400);
    }
    expect((await call("GET", "/stats/XX/all-controllers", undefined, key)).statusCode).toBe(404);
    expect((await db.query("SELECT last_used_at FROM division_tokens WHERE label='VATPAC Ops'")).rows[0].last_used_at).not.toBeNull();

    // Revoked: it stops working at once.
    expect((await call("DELETE", `/api/v1/admin/divisions/australia/tokens/${made.json().id}`, undefined, consoleToken)).json())
      .toEqual({ revoked: true });
    expect((await call("GET", "/stats/PAC/cid/1000004?days=2", undefined, key)).statusCode).toBe(401);
    expect((await call("DELETE", `/api/v1/admin/divisions/australia/tokens/${made.json().id}`, undefined, consoleToken)).statusCode).toBe(404);

    // Changed from the console, with its token only.
    expect((await call("PUT", "/api/v1/admin/divisions/australia", { code: "AUS" })).statusCode).toBe(401);
    expect((await call("PUT", "/api/v1/admin/divisions/australia", { code: "a!" }, consoleToken)).statusCode).toBe(400);
    expect((await call("PUT", "/api/v1/admin/divisions/australia", { code: "nz" }, consoleToken)).statusCode).toBe(409);
    expect((await call("PUT", "/api/v1/admin/divisions/atlantis", { code: "ATL" }, consoleToken)).statusCode).toBe(404);
    const renamed = await call("PUT", "/api/v1/admin/divisions/australia", { code: "aus" }, consoleToken);
    expect(renamed.json()).toMatchObject({ code: "AUS", url: "/stats/AUS" });
    expect((await call("GET", "/stats/AUS")).statusCode).toBe(200);
    expect((await call("GET", "/stats/PAC")).statusCode).toBe(404);
    expect((await call("GET", "/api/v1/admin/divisions", undefined, consoleToken)).json()).toHaveLength(3);
    await call("PUT", "/api/v1/admin/divisions/australia", { code: "PAC" }, consoleToken);
  });
  it("counts what each endpoint is asked and the data it moves, for the console, the most data first", async () => {
    const { flushTraffic, noteTraffic } = await import("./traffic.js");
    await flushTraffic();
    await db.query("TRUNCATE api_traffic");
    const read = async (query = "") => app.inject({
      method: "GET", url: `/api/v1/admin/traffic${query}`, remoteAddress, headers: { authorization: `Bearer ${consoleToken}` }
    });
    type Group = { id: string; hits: number; bytes: number; endpoints: Array<{ endpoint: string; hits: number; bytes_in: number; bytes_out: number; bytes: number }> };
    const group = (response: { json: () => { groups: Group[] } }, id: string) => response.json().groups.find(g => g.id === id)!;

    expect((await app.inject({ method: "GET", url: "/api/v1/admin/traffic", remoteAddress })).statusCode).toBe(401);
    expect((await read("?hours=0")).statusCode).toBe(400);
    expect((await read("?hours=99999")).statusCode).toBe(400);
    await flushTraffic();
    await db.query("TRUNCATE api_traffic");

    const ops = await app.inject({ method: "GET", url: "/api/v1/map/ops?server=live", remoteAddress });
    const sync = [await get("/sectors/sync", primary), await get("/sectors/sync", primary)];
    const flight = body(primary, { flights: [{ callsign: "QFA1", controlling_cid: null }] });
    const batch = await app.inject({ method: "POST", url: "/api/v1/fdr/batch", payload: flight, remoteAddress });
    // By the route, never the address: two flights are one line. A HEAD sends no body.
    await get("/fdr/QFA1", primary);
    await get("/fdr/QFA2", primary);
    await app.inject({ method: "HEAD", url: "/health", remoteAddress });
    await app.inject({ method: "GET", url: "/wp-login.php", remoteAddress });

    const first = await read();
    expect(first.statusCode).toBe(200);
    expect(first.json().since).not.toBeNull();
    expect(group(first, "map").endpoints).toEqual([expect.objectContaining({ endpoint: "GET /api/v1/map/ops", hits: 1, bytes_in: 0, bytes_out: ops.rawPayload.length })]);
    const down = group(first, "to_plugin");
    expect(down.endpoints.find(e => e.endpoint === "GET /api/v1/sectors/sync"))
      .toMatchObject({ hits: 2, bytes_out: sync.reduce((n, r) => n + r.rawPayload.length, 0) });
    expect(down.endpoints.find(e => e.endpoint === "GET /api/v1/fdr/:callsign")!.hits).toBe(2);
    expect(down.bytes).toBe(down.endpoints.reduce((n, e) => n + e.bytes, 0));
    expect(down.endpoints.map(e => e.bytes)).toEqual(down.endpoints.map(e => e.bytes).sort((a, b) => b - a));
    expect(group(first, "from_plugin").endpoints).toEqual([expect.objectContaining({
      endpoint: "POST /api/v1/fdr/batch", hits: 1, bytes_in: Buffer.byteLength(JSON.stringify(flight)), bytes_out: batch.rawPayload.length })]);
    const rest = group(first, "other").endpoints;
    expect(rest.find(e => e.endpoint === "GET /health")).toMatchObject({ hits: 1, bytes: 0 });
    expect(rest.find(e => e.endpoint === "unknown")).toMatchObject({ hits: 1, label: "Addresses that don't exist" });

    // Added to the same hour's row; an older one is only in a longer period; the oldest are cleared.
    await app.inject({ method: "GET", url: "/api/v1/map/ops?server=live", remoteAddress });
    await db.query(`INSERT INTO api_traffic (hour,endpoint,hits,bytes_out) VALUES
      (now()-interval '3 days','GET /api/v1/map/ops',10,1), (now()-interval '91 days','GET /api/v1/map/ops',100,1)`);
    expect(group(await read(), "map").hits).toBe(2);
    expect(group(await read("?hours=168"), "map").hits).toBe(12);
    await runMaintenance();
    expect((await db.query("SELECT count(*)::int AS n FROM api_traffic WHERE hour < now()-interval '90 days'")).rows[0].n).toBe(0);

    // What could not be written is kept, and written with the next.
    await db.query("ALTER TABLE api_traffic RENAME TO api_traffic_away");
    noteTraffic("GET /api/v1/map/routes", { hits: 3, bytesOut: 9 });
    await expect(flushTraffic()).rejects.toThrow();
    await db.query("ALTER TABLE api_traffic_away RENAME TO api_traffic");
    expect(group(await read(), "map").endpoints.find(e => e.endpoint === "GET /api/v1/map/routes")).toMatchObject({ hits: 3, bytes: 9 });
  });

  it("counts the change signals apart for the map and the plugins", async () => {
    const { flushTraffic } = await import("./traffic.js");
    await flushTraffic();
    await db.query("TRUNCATE api_traffic");
    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    const open = async (headers: Record<string, string>) => {
      const stop = new AbortController();
      const response = await fetch(`${address}/api/v1/events?server=live`, { headers, signal: stop.signal });
      await response.body!.getReader().read();
      stop.abort();
    };
    await open({ origin: "https://ozserver.org" });
    await open({});
    await open({});
    await new Promise(done => setTimeout(done, 200));
    await flushTraffic();
    const rows = (await db.query("SELECT endpoint,hits::int,bytes_out::int FROM api_traffic WHERE endpoint LIKE '%/events%' ORDER BY endpoint")).rows;
    const greeting = ": connected\n\n".length;
    expect(rows).toEqual([
      { endpoint: "GET /api/v1/events (plugin)", hits: 2, bytes_out: 2 * greeting },
      { endpoint: "GET /api/v1/events (website)", hits: 1, bytes_out: greeting }
    ]);
  });

  it("keeps each tracked flight's TAS check for the console, the ones out by over two minutes first", async () => {
    const at = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
    const flight = (callsign: string, extra: Record<string, unknown>) => ({
      callsign, waypoint: "TESAT", eto: at(10), status: "monitoring", rfl: 37000, altitude: 37000, tas: 450, ground_speed: 455, ...extra
    });
    const admin = (query = "") => app.inject({
      method: "GET", url: `/api/v1/admin/tas${query}`, remoteAddress, headers: { authorization: `Bearer ${consoleToken}` }
    });

    expect((await post("/tas", primary, { flights: [{ callsign: "X" }] })).statusCode).toBe(422);
    expect((await post("/tas", primary, { flights: [
      flight("QFA1", { projected_delta_seconds: 30 }),
      // Passed its last waypoint three minutes late.
      // Its leg was planned at 20 minutes at 450 kt and took 23: 450 x 20/23 = 391, so 390 kt.
      flight("ANZ2", { projected_delta_seconds: 10, last: { waypoint: "SOSIB", eto: at(-20), ato: at(-17), delta_seconds: 180, start: at(-40), tas: 450 } }),
      // Heading for its next one 2.5 minutes early.
      flight("VOZ3", { projected_delta_seconds: -150 }),
      // Vectored: its projection does not count.
      flight("JST4", { status: "vectored", leg_spoiled: "vectored", projected_delta_seconds: -400 })
    ] })).statusCode).toBe(200);

    expect((await app.inject({ method: "GET", url: "/api/v1/admin/tas", remoteAddress })).statusCode).toBe(401);
    const read = (await admin("?server=live")).json();
    expect(read.flag_seconds).toBe(120);
    expect(read.flights.map((f: { callsign: string; flagged: boolean }) => `${f.callsign}:${f.flagged}`))
      .toEqual(["ANZ2:true", "VOZ3:true", "JST4:false", "QFA1:false"]);
    expect(read.flights[0]).toMatchObject({ delta_seconds: 180, recommended_tas: 390, tracked_by: primary.callsign, server: "live" });
    // No leg start sent: no recommendation.
    expect(read.flights[1]).toMatchObject({ callsign: "VOZ3", recommended_tas: null });
    expect((await admin("?server=sb1")).json().flights).toEqual([]);
    expect((await admin("?server=moon")).statusCode).toBe(400);

    // No longer tracked by this controller: gone from the console with its next report.
    expect((await post("/tas", primary, { flights: [flight("QFA1", {})] })).json()).toEqual({ legs: [] });
    expect((await admin()).json().flights.map((f: { callsign: string }) => f.callsign)).toEqual(["QFA1"]);

    // Picked up part way along a leg (a restart, a handoff): the leg timed so far is carried over,
    // with its last result, and handed back to the plugin. A different waypoint carries nothing.
    const waiting = (callsign: string, waypoint: string) =>
      flight(callsign, { waypoint, eto: null, status: "waiting", projected_delta_seconds: null });
    const carried = (await post("/tas", extender, { flights: [waiting("ANZ2", "TESAT"), waiting("JST4", "TESAT"), waiting("VOZ3", "OTHER")] })).json();
    expect(carried.legs).toEqual([
      { callsign: "ANZ2", waypoint: "TESAT", eto: expect.any(String), leg_start: null, leg_tas: null, leg_spoiled: null,
        last: { waypoint: "SOSIB", eto: expect.any(String), ato: expect.any(String), delta_seconds: 180, start: expect.any(String), tas: 450 } },
      { callsign: "JST4", waypoint: "TESAT", eto: expect.any(String), leg_start: null, leg_tas: null, leg_spoiled: "vectored", last: null }
    ]);
    const after = (await admin()).json().flights as Array<{ callsign: string; status: string; eto: string | null; tracked_by: string }>;
    expect(after.map(f => `${f.callsign}:${f.status}:${f.eto ? "eto" : "-"}:${f.tracked_by}`)).toEqual([
      `ANZ2:monitoring:eto:${extender.callsign}`,
      `JST4:vectored:eto:${extender.callsign}`,
      `QFA1:monitoring:eto:${primary.callsign}`,
      `VOZ3:waiting:-:${extender.callsign}`
    ]);
  });
  it("lists every controller connected during an event, from its recording and the sessions, by name where VATSIM gave one", async () => {
    await db.query("TRUNCATE record_events, record_frames, controller_sessions CASCADE");
    await db.query("TRUNCATE controller_names");
    await db.query(
      `INSERT INTO record_events (id,name,start_time,end_time) VALUES (95,'Past Night',now()-interval '3 hours',now()-interval '1 hour')`);
    // Two controllers lists, as frames record them, and frames a minute apart naming them.
    const blob = async (data: unknown) => Number((await db.query(
      "INSERT INTO record_blobs (hash,data) VALUES ($1,$2) RETURNING id", [`event-controllers-${Math.random()}`, JSON.stringify(data)])).rows[0].id);
    const both = await blob([{ cid: 1000001, callsign: "XX-GRP_CTR", region: "australia" }, { cid: 1000002, callsign: "XX-SY_APP" }]);
    const one = await blob([{ cid: 1000002, callsign: "XX-SY_APP" }]);
    const frame = (minutesAgo: number, controllers: number) => db.query(
      "INSERT INTO record_frames (at,ops,controllers,atis,arrivals,aircraft) VALUES (date_trunc('minute',now())-($1*interval '1 minute'),$2,$2,$2,$2,'[]')",
      [minutesAgo, controllers]);
    for (const minutes of [170, 169, 168]) await frame(minutes, both);
    await frame(167, one);
    for (const minutes of [120, 119]) await frame(minutes, both);
    // Long before the event: not part of it.
    await frame(60 * 24 * 10, both);
    // A connection only the sessions know of, and one that runs on from where the recording has it.
    await db.query(
      `INSERT INTO controller_sessions (cid,callsign,logon_at,last_seen_at) VALUES
         (1000003,'XX-INL_CTR',date_trunc('minute',now())-interval '100 minutes',date_trunc('minute',now())-interval '70 minutes'),
         (1000002,'XX-SY_APP',date_trunc('minute',now())-interval '123 minutes',date_trunc('minute',now())-interval '100 minutes')`);
    await db.query("INSERT INTO controller_names (cid,name) VALUES (1000001,'Joshua M')");

    const get = (id: string, token: string | null = consoleToken) => app.inject({
      method: "GET", remoteAddress, url: `/api/v1/admin/records/${id}/controllers`,
      headers: token ? { authorization: `Bearer ${token}` } : {}
    });
    expect((await get("95", null)).statusCode).toBe(401);
    expect((await get("96")).statusCode).toBe(404);

    const body = (await get("95")).json();
    expect(body.event).toMatchObject({ id: 95, name: "Past Night" });
    const now = Date.now() - Date.now() % 60_000;
    const ago = (iso: string) => Math.round((now - Date.parse(iso)) / 60_000);
    expect(body.controllers.map((c: { cid: number; name: string | null; connections: Array<{ callsign: string; from: string; to: string }> }) =>
      `${c.name ?? c.cid}: ${c.connections.map(x => `${x.callsign} ${ago(x.from)}-${ago(x.to)}`).join(", ")}`))
      .toEqual([
        "Joshua M: XX-GRP_CTR 170-168, XX-GRP_CTR 120-119",
        "1000002: XX-SY_APP 170-167, XX-SY_APP 123-100",
        "1000003: XX-INL_CTR 100-70"
      ]);
    expect(body.controllers[1]).toMatchObject({ minutes: 26, connections: [{ online: false }, { online: false }] });
    // The region the recording gave, or else the one the dataset's callsign prefix ("XX") is in.
    expect(body.controllers[0].connections.map((c: { region: string | null }) => c.region)).toEqual(["australia", "australia"]);
    expect(body.controllers[2].connections[0].region).toBe("australia");
  });
  it("limits how fast one address may call", async () => {
    const limited = await (await import("./app.js")).buildApp();
    try {
      const statuses: number[] = [];
      for (let attempt = 0; attempt < 320; attempt++) {
        statuses.push((await limited.inject({ method: "GET", url: "/api/v1/servers" })).statusCode);
      }
      expect(statuses.slice(0, 300).every(status => status === 200)).toBe(true);
      expect(statuses.at(-1)).toBe(429);
      // The health check is what the deploy gates on, and must never be turned away.
      expect((await limited.inject({ method: "GET", url: "/health" })).statusCode).toBe(200);
    } finally {
      await limited.close();
    }
  });

  it("sends the sector shapes compact, compressed and once", async () => {
    const boundary = [[{ lat: -30.123456789, lon: 150.987654321 }, { lat: -31, lon: 151 }, { lat: -32, lon: 150 }]];
    const compact = [[{ lat: -30.1235, lon: 150.9877 }, { lat: -31, lon: 151 }, { lat: -32, lon: 150 }]];
    const shapes = (headers: Record<string, string> = {}) =>
      app.inject({ method: "GET", url: "/api/v1/map/sector-shapes", remoteAddress, headers });
    const grp = (rows: Array<{ name: string; boundary: unknown }>) => rows.find(row => row.name === "GRP")!.boundary;
    await shapes();
    await db.query("UPDATE sectors SET boundary=$1::jsonb,updated_at=clock_timestamp() WHERE name='GRP'", [JSON.stringify(boundary)]);
    try {
      const plain = await shapes();
      expect(grp(plain.json())).toEqual(compact);
      expect(plain.headers["content-encoding"]).toBeUndefined();

      const brotli = await vi.waitFor(async () => {
        const answer = await shapes({ "accept-encoding": "gzip, br" });
        expect(answer.headers["content-encoding"]).toBe("br");
        return answer;
      });
      expect(JSON.parse(brotliDecompressSync(brotli.rawPayload).toString())).toEqual(plain.json());

      const again = await shapes({ "if-none-match": String(plain.headers.etag) });
      expect([again.statusCode, again.body]).toEqual([304, ""]);

      await post("/sectors/GRP/claim", primary);
      const held = await app.inject({ method: "GET", url: "/api/v1/map/sectors?server=live", remoteAddress });
      expect(grp(held.json())).toEqual(compact);
    } finally {
      await db.query("UPDATE sectors SET boundary='[]',updated_at=clock_timestamp() WHERE name='GRP'");
    }
  });
});
