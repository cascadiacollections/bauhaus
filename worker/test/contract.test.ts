/**
 * The API contract bauhaus-android and bauhaus-tv rely on, end to end over
 * the production storage adapter and an in-memory GitHub Releases.
 *
 * The clients had to be hardened against dates such as `+12026-12-16` and
 * `20E6-12-16`, and against a missing `published_date`. These pin down that
 * the Worker never emits one: every date in /api/archive, its `oldest` and its
 * `next` links is a strict YYYY-MM-DD calendar day; the archive lists exactly
 * the days the date routes serve; and each served day's metadata carries its
 * own `published_date`.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import worker from "../src/index";
import { isCalendarDate } from "../src/storage";
import { fc, FUZZ_TIMEOUT, runs } from "./fuzz/config";
import { FakeCache, publish, REPO, serve, type Day } from "./fuzz/github";

const STRICT_DAY = /^\d{4}-\d{2}-\d{2}$/;
const TODAY = "2026-12-16";

/** Entries a dates.json could hold that are not days, including the ones the clients met. */
const JUNK = [
  "+12026-12-16", "20E6-12-16", "-002026-12-16", "2026-1-5", " 2026-12-14", "2026-12-14\n",
  "2026-12-14T00:00:00Z", "2026-02-30", "2026-13-01", "２０２６-12-14", "", "null", null, 20261214, {},
];

const env = () => ({
  ASSETS_REPO: REPO,
  WEB_VITALS: {} as AnalyticsEngineDataset,
  WEB_ERRORS: {} as AnalyticsEngineDataset,
  ALLOWED_ORIGINS: "",
});

const get = (path: string) => worker.fetch(new Request(`https://bauhaus.example${path}`), env());

/** Day releases for `published` (oldest first), each with metadata and a dates.json that also holds `junk`. */
function releases(published: string[], junk: unknown[] = []): Day[] {
  return published.map((date, i) => ({
    date,
    dates: [...junk, ...published.slice(0, i + 1).reverse()] as string[],
    assets: {
      "stylized.jpg": `stylized-${date}`,
      "original.jpg": `original-${date}`,
      "manifest.json": JSON.stringify({ date }),
      "metadata.json": JSON.stringify({ title: `Art ${date}`, published_date: date, license: "CC0-1.0" }),
    },
  }));
}

/** Every date the archive lists, walking its `next` links, plus the `oldest` each page reported. */
async function walkArchive(limit: number): Promise<{ dates: string[]; oldest: Set<unknown>; links: string[] }> {
  const dates: string[] = [];
  const oldest = new Set<unknown>();
  const links: string[] = [];
  let next: string | undefined = `/api/archive?limit=${limit}`;
  while (next) {
    links.push(next);
    const res = await get(next);
    expect(res.status, next).toBe(200);
    const body = (await res.json()) as { dates: string[]; count: number; oldest?: unknown; next?: string };
    expect(body.count).toBe(body.dates.length);
    dates.push(...body.dates);
    oldest.add(body.oldest);
    next = body.next;
    expect(links.length).toBeLessThan(100);
  }
  return { dates, oldest, links };
}

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse(`${TODAY}T12:00:00Z`), toFake: ["Date"] });
  vi.stubGlobal("caches", { default: new FakeCache() });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("API contract: dates", () => {
  // 2026-12-13 is a gap: that day's run failed and nothing was published.
  const PUBLISHED = ["2026-12-10", "2026-12-11", "2026-12-12", "2026-12-14", "2026-12-15", TODAY];
  const GAP = "2026-12-13";

  it("lists only strict calendar days, newest first, whatever dates.json holds", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    serve(await publish(releases(PUBLISHED, JUNK)));
    const { dates, oldest, links } = await walkArchive(2);

    expect(dates).toEqual([...PUBLISHED].reverse());
    for (const date of dates) {
      expect(date).toMatch(STRICT_DAY);
      expect(isCalendarDate(date)).toBe(true);
    }
    // The same real first day on every page, so a picker is bounded by one request.
    expect([...oldest]).toEqual([PUBLISHED[0]]);
    for (const link of links.slice(1)) {
      expect(new URL(link, "https://x").searchParams.get("before")).toMatch(STRICT_DAY);
    }
  });

  it("does not list a day with no artwork, and serves every day it lists", async () => {
    serve(await publish(releases(PUBLISHED)));
    const { dates } = await walkArchive(1000);
    expect(dates).not.toContain(GAP);

    for (const date of dates) {
      for (const path of [`/api/${date}`, `/api/${date}/original`, `/api/${date}.json`, `/api/${date}.manifest.json`]) {
        expect((await get(path)).status, path).toBe(200);
      }
      const meta = (await (await get(`/api/${date}.json`)).json()) as { published_date?: unknown };
      expect(meta.published_date).toBe(date);
    }
  });

  it("answers a day the archive does not list with a 404 on every route, without looking it up", async () => {
    const upstream = serve(await publish(releases(PUBLISHED)));
    for (const date of [GAP, "2026-12-09", "1999-01-01", "0001-01-01"]) {
      for (const path of [`/api/${date}`, `/api/${date}/original`, `/api/${date}.json`, `/api/${date}.manifest.json`, `/api/${date}.json.sig`]) {
        const res = await get(path);
        expect(res.status, path).toBe(404);
        expect(await res.json()).toEqual({ error: `No artwork for ${date}` });
      }
      expect(upstream.requested.filter((u) => u.includes(`/art-${date}/`)), date).toEqual([]);
    }
  });

  it("reports today's date strictly in today.json and health", async () => {
    serve(await publish(releases(PUBLISHED, JUNK)));
    const today = (await (await get("/api/today.json")).json()) as { published_date: string };
    expect(today.published_date).toBe(TODAY);
    const health = (await (await get("/api/health")).json()) as { date: string };
    expect(health.date).toBe(TODAY);
  });

  it("omits oldest only when nothing is published", async () => {
    serve(new Map());
    const res = await get("/api/archive");
    expect(await res.json()).toEqual({ dates: [], count: 0, total: 0 });
  });

  it("holds for any archive and any junk in its dates.json", { timeout: FUZZ_TIMEOUT }, async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    // Up to 13 days back from TODAY, which the latest-day probe always covers.
    const days = Array.from({ length: 13 }, (_, i) => new Date(Date.parse(`${TODAY}T00:00:00Z`) - i * 86_400_000).toISOString().slice(0, 10));
    await fc.assert(
      fc.asyncProperty(
        fc.subarray(days, { minLength: 1 }),
        fc.array(fc.oneof(fc.constantFrom(...JUNK), fc.string({ maxLength: 12 }), fc.jsonValue({ maxDepth: 1 })), { maxLength: 4 }),
        fc.integer({ min: 1, max: 5 }),
        fc.constantFrom(...days),
        async (picked, junk, limit, probe) => {
          const published = [...picked].sort();
          vi.stubGlobal("caches", { default: new FakeCache() });
          serve(await publish(releases(published, junk)));
          const { dates, oldest } = await walkArchive(limit);
          expect(dates).toEqual([...published].reverse());
          expect([...oldest]).toEqual([published[0]]);
          const status = (await get(`/api/${probe}.json`)).status;
          expect(status).toBe(published.includes(probe) ? 200 : 404);
        },
      ),
      runs(0.1),
    );
  });
});

describe("API contract: credits", () => {
  it("passes the published metadata through byte for byte", async () => {
    // The Worker never rewrites metadata.json (its ETag and PGP signature are
    // over those bytes), so credit text is exactly what the pipeline wrote:
    // fetch._text decodes entities and drops markup before it is published.
    const body = JSON.stringify({
      title: "Rain & Wind", artist: "Utagawa Hiroshige 歌川広重", license: "CC0-1.0", published_date: TODAY,
    });
    serve(await publish([{ date: TODAY, dates: [TODAY], assets: { "metadata.json": body } }]));
    expect(await (await get(`/api/${TODAY}.json`)).text()).toBe(body);
  });
});
