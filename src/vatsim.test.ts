import { afterEach, beforeEach, expect, it, vi } from "vitest";

const FEED = "https://data.vatsim.test/feed.json";
const STATUS = "https://status.vatsim.net/status.json";
let asked: string[] = [];
let feedUp = true;

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  asked = [];
  feedUp = true;
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    asked.push(url);
    if (url === STATUS) return Response.json({ data: { v3: [FEED] } });
    return feedUp ? Response.json({ pilots: [], controllers: [] }) : new Response("", { status: 503 });
  }));
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

// Past the 15 s window, and past the two minutes the last feed stands in for, so each call waits for its own fetch.
const later = () => vi.advanceTimersByTime(3 * 60_000);

it("asks for the feed's address once a day, not with every feed", async () => {
  const { vatsimData } = await import("./vatsim.js");
  await vatsimData(); later(); await vatsimData(); later(); await vatsimData();
  expect(asked).toEqual([STATUS, FEED, FEED, FEED]);

  vi.advanceTimersByTime(24 * 60 * 60_000);
  await vatsimData();
  expect(asked.slice(4)).toEqual([STATUS, FEED]);
});

it("asks for the address again after a fetch from it fails", async () => {
  const { vatsimData } = await import("./vatsim.js");
  await vatsimData(); later();
  feedUp = false;
  expect(await vatsimData()).toBeNull(); later();
  feedUp = true;
  expect(await vatsimData()).not.toBeNull();
  expect(asked).toEqual([STATUS, FEED, FEED, STATUS, FEED]);
});
