import { gzipSync } from "node:zlib";
import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { acceptsGzip, gunzipBody } from "./encoding.js";

describe("compressed request bodies", () => {
  const app = Fastify({ bodyLimit: 10_000 });
  app.addHook("preParsing", gunzipBody);
  app.post("/", async request => request.body);
  const send = (payload: Buffer | string, encoding?: string) => app.inject({
    method: "POST", url: "/", payload, headers: { "content-type": "application/json", ...(encoding ? { "content-encoding": encoding } : {}) }
  });
  const flights = { flights: Array.from({ length: 50 }, (_, i) => ({ callsign: `QFA${i}`, lat: -33.9 - i })) };

  it("read the same as plain ones", async () => {
    expect((await send(gzipSync(JSON.stringify(flights)), "gzip")).json()).toEqual(flights);
    expect((await send(JSON.stringify(flights))).json()).toEqual(flights);
  });
  it("are held to the limit once unpacked", async () => {
    const bomb = gzipSync(JSON.stringify({ a: "x".repeat(5_000_000) }));
    expect(bomb.length).toBeLessThan(10_000);
    expect((await send(bomb, "gzip")).statusCode).toBe(413);
  });
  it("are refused, not a fault, when damaged or packed some other way", async () => {
    expect((await send("not gzip", "gzip")).statusCode).toBe(400);
    expect((await send(gzipSync(JSON.stringify(flights)).subarray(0, 60), "gzip")).statusCode).toBe(400);
    expect((await send("{}", "br")).statusCode).toBe(415);
  });
});

it("reads Accept-Encoding", () => {
  expect(["gzip", "gzip, deflate", "br, GZIP;q=0.5"].map(acceptsGzip)).toEqual([true, true, true]);
  expect([undefined, "", "br", "gzip;q=0", "gzip; q=0.0"].map(acceptsGzip)).toEqual([false, false, false, false, false]);
});
