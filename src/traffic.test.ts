import Fastify from "fastify";
import { beforeAll, describe, expect, it } from "vitest";

// Neither of these touches the database: the pool only connects when it is first asked something.
process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:1/unused";

type Traffic = typeof import("./traffic.js");
let traffic: Traffic;
beforeAll(async () => { traffic = await import("./traffic.js"); });

describe("the endpoint descriptions", () => {
  it("cover every route, and nothing that is not one", async () => {
    // Every route the real app registers, seen by watching them being added.
    const { buildApp } = await import("./app.js");
    const app = await buildApp();
    await app.ready();
    const routes = [...app.countedRoutes]
      .flatMap(route => route === "GET /api/v1/events" ? [`${route} (website)`, `${route} (plugin)`] : [route]);
    expect(Object.keys(traffic.ENDPOINTS).filter(key => key !== traffic.UNKNOWN).sort()).toEqual(routes.sort());
    await app.close();
  });

  it("belong to a group and say something", () => {
    const groups = traffic.TRAFFIC_GROUPS.map(group => group.id);
    for (const [endpoint, info] of Object.entries(traffic.ENDPOINTS)) {
      expect(groups, endpoint).toContain(info.group);
      expect(info.label.length, endpoint).toBeGreaterThan(3);
      expect(info.description, endpoint).toMatch(/\.$/);
    }
  });
});

describe("counting", () => {
  it("does not get in the way of the answers", async () => {
    const app = Fastify();
    traffic.countTraffic(app, 100);
    app.get("/things/:id", async () => ({ ok: true }));
    expect((await app.inject("/things/7")).json()).toEqual({ ok: true });
    expect((await app.inject("/nothing")).statusCode).toBe(404);
    await app.close();
  });
});
