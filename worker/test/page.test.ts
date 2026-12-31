/**
 * The day viewer: GET|HEAD / and /?date=YYYY-MM-DD (src/page.ts).
 *
 * Route tests run the production storage adapter over an in-memory GitHub
 * Releases, so they also pin down what each request costs upstream.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { type FeedMetadata } from "../src/feed";
import worker from "../src/index";
import {
  archivePosition,
  dayHref,
  licenseLabel,
  longDate,
  PAGE_STYLE,
  pageCsp,
  renderDayPage,
  renderMissingPage,
} from "../src/page";
import { FakeCache, publish, REPO, serve, type Bytes } from "./fuzz/github";
import { parsePage, type Element } from "./fuzz/markup";

const ORIGIN = "https://bauhaus.example";
/** Published days, oldest first, with nothing on 2026-11-06. */
const OLDEST = "2026-11-05";
const PREV = "2026-11-07";
const NEWEST = "2026-11-08";
const GAP = "2026-11-06";
const DATES = [OLDEST, PREV, NEWEST];

function meta(overrides: Partial<FeedMetadata> = {}): FeedMetadata {
  return {
    published_date: NEWEST,
    title: "Austrian Soldiers",
    artist: "Wilhelm von Kobell",
    date: "late 18th–19th century",
    source: "met",
    source_url: "https://www.metmuseum.org/art/collection/search/372678",
    license: "CC0-1.0",
    license_url: "https://creativecommons.org/publicdomain/zero/1.0/",
    style_artist: "Claude Monet",
    style_title: "Water Lilies",
    style_source_url: "https://www.artic.edu/artworks/16568/water-lilies",
    variants: [{ type: "stylized", width: 3736, height: 2926 }],
    ...overrides,
  };
}

const POSITION = { oldest: OLDEST, newest: NEWEST, prev: PREV };

const env = () => ({
  ASSETS_REPO: REPO,
  WEB_VITALS: {} as AnalyticsEngineDataset,
  WEB_ERRORS: {} as AnalyticsEngineDataset,
  ALLOWED_ORIGINS: "",
});

/** Publishes DATES (NEWEST's metadata.json is `newest`) and serves them; returns the upstream log. */
async function serveArchive(newest: Bytes = JSON.stringify(meta())) {
  return serve(
    await publish(
      DATES.map((date, i) => ({
        date,
        dates: DATES.slice(0, i + 1),
        assets: {
          "stylized.jpg": "jpeg-bytes",
          "metadata.json": date === NEWEST ? newest : JSON.stringify(meta({ title: `Day ${date}` })),
        },
      })),
    ),
  );
}

function get(target: string, init: RequestInit = {}): Promise<Response> {
  return worker.fetch(new Request(`${ORIGIN}${target}`, init), env());
}

const byName = (elements: Element[], name: string) => elements.filter((e) => e.name === name);
const one = (elements: Element[], name: string) => {
  const found = byName(elements, name);
  expect(found, name).toHaveLength(1);
  return found[0];
};
/** All text inside an element, its descendants' included. */
const textOf = (e: Element): string => e.text + e.children.map(textOf).join("");

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse(`${NEWEST}T12:00:00Z`), toFake: ["Date"] });
  vi.stubGlobal("caches", { default: new FakeCache() });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("page helpers", () => {
  it("reads CC0 out as words and leaves other licenses as written", () => {
    expect(licenseLabel("CC0-1.0")).toBe("Public domain (CC0 1.0)");
    expect(licenseLabel("Unsplash License")).toBe("Unsplash License");
    expect(licenseLabel("constructor")).toBe("constructor");
  });

  it("places a day between its published neighbours, published or not", () => {
    expect(archivePosition([], NEWEST)).toBeNull();
    expect(archivePosition(DATES, NEWEST)).toEqual({ oldest: OLDEST, newest: NEWEST, prev: PREV });
    expect(archivePosition(DATES, OLDEST)).toEqual({ oldest: OLDEST, newest: NEWEST, next: PREV });
    expect(archivePosition(DATES, PREV)).toEqual({ oldest: OLDEST, newest: NEWEST, prev: OLDEST, next: NEWEST });
    expect(archivePosition(DATES, GAP)).toEqual({ oldest: OLDEST, newest: NEWEST, prev: OLDEST, next: PREV });
    expect(archivePosition(DATES, "2026-01-01")).toEqual({ oldest: OLDEST, newest: NEWEST, next: OLDEST });
    expect(archivePosition(DATES, "2027-01-01")).toEqual({ oldest: OLDEST, newest: NEWEST, prev: NEWEST });
  });

  it("writes the day in UTC, so it never slips a day in a western zone", () => {
    expect(longDate("2026-12-16")).toBe("December 16, 2026");
    expect(longDate("2026-01-01")).toBe("January 1, 2026");
    expect(dayHref("2026-12-16")).toBe("/?date=2026-12-16");
  });

  it("allows the stylesheet by its hash and nothing else inline", async () => {
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(PAGE_STYLE)));
    const hash = btoa(String.fromCharCode(...digest));
    const csp = await pageCsp();
    expect(csp).toContain(`style-src 'sha256-${hash}'`);
    expect(csp).toMatch(/^default-src 'none'/);
    expect(csp).not.toMatch(/script-src|unsafe-inline/);
    expect(csp).toContain("img-src 'self'");
    expect(csp).toContain("form-action 'self'");
  });
});

describe("renderDayPage", () => {
  it("shows the artwork, its credit, the collection's name and the license in words", () => {
    const html = renderDayPage(NEWEST, meta(), POSITION, ORIGIN);
    const page = parsePage(html);

    expect(textOf(one(page, "h1"))).toBe("Austrian Soldiers");
    expect(textOf(one(page, "title"))).toBe("Austrian Soldiers by Wilhelm von Kobell · Bauhaus, November 8, 2026");
    expect(one(page, "time").attributes.datetime).toBe(NEWEST);

    const img = one(page, "img");
    expect(img.attributes).toMatchObject({
      src: `/api/${NEWEST}`,
      alt: "Austrian Soldiers by Wilhelm von Kobell, restyled in the style of Claude Monet",
      width: "3736",
      height: "2926",
    });

    const facts = Object.fromEntries(
      byName(page, "dt").map((dt, i) => [textOf(dt), textOf(byName(page, "dd")[i])]),
    );
    expect(html).toContain(
      "<figcaption><cite>Austrian Soldiers</cite> by Wilhelm von Kobell (late 18th–19th century).</figcaption>",
    );
    expect(facts).toEqual({
      Source: "The Metropolitan Museum of Art",
      License: "Public domain (CC0 1.0)",
      // textOf loses the order of mixed content; the markup is checked below.
      Style: expect.any(String),
    });
    expect(html).toContain(
      `<dt>Style</dt><dd><a href="https://www.artic.edu/artworks/16568/water-lilies"><cite>Water Lilies</cite></a> by Claude Monet</dd>`,
    );
    const links = byName(page, "a").map((a) => [textOf(a), a.attributes.href]);
    expect(links).toContainEqual(["The Metropolitan Museum of Art", "https://www.metmuseum.org/art/collection/search/372678"]);
    expect(links).toContainEqual(["Public domain (CC0 1.0)", "https://creativecommons.org/publicdomain/zero/1.0/"]);
    expect(links).toContainEqual(["Original", `/api/${NEWEST}/original`]);
    expect(links).toContainEqual(["Metadata (JSON)", `/api/${NEWEST}.json`]);
    expect(html).toContain(`<link rel="canonical" href="${ORIGIN}/?date=${NEWEST}">`);
  });

  it("bounds the picker to the archive and links the days either side", () => {
    const page = parsePage(renderDayPage(PREV, meta(), { oldest: OLDEST, newest: NEWEST, prev: OLDEST, next: NEWEST }, ORIGIN));

    const nav = one(page, "nav");
    expect(nav.attributes["aria-label"]).toBe("Archive");
    const input = one(page, "input");
    expect(input.attributes).toMatchObject({ type: "date", id: "date", name: "date", min: OLDEST, max: NEWEST, value: PREV });
    expect(one(page, "label").attributes.for).toBe("date");
    expect(one(page, "form").attributes).toMatchObject({ method: "get", action: "/" });
    expect(textOf(page.find((e) => e.attributes.id === input.attributes["aria-describedby"])!)).toBe(
      "November 5, 2026 to November 8, 2026",
    );

    const rel = Object.fromEntries(byName(page, "a").filter((a) => a.attributes.rel).map((a) => [a.attributes.rel, a.attributes.href]));
    expect(rel).toEqual({ prev: `/?date=${OLDEST}`, next: `/?date=${NEWEST}` });
  });

  it("leaves out a neighbour that does not exist", () => {
    const page = parsePage(renderDayPage(NEWEST, meta(), POSITION, ORIGIN));
    expect(byName(page, "a").filter((a) => a.attributes.rel).map((a) => a.attributes.rel)).toEqual(["prev"]);
  });

  it("names an Unsplash photo by its photographer and keeps an unknown source as written", () => {
    const page = parsePage(
      renderDayPage(
        NEWEST,
        meta({
          artist: "",
          photographer: "Ansel A.",
          photographer_url: "https://unsplash.com/@ansel",
          source: "unsplash",
          license: "Unsplash License",
          license_url: "https://unsplash.com/license",
        }),
        POSITION,
        ORIGIN,
      ),
    );
    const facts = Object.fromEntries(byName(page, "dt").map((dt, i) => [textOf(dt), textOf(byName(page, "dd")[i])]));
    expect(facts).toMatchObject({ Source: "Unsplash", License: "Unsplash License" });
    const credit = byName(page, "a").find((a) => textOf(a) === "Ansel A.");
    expect(credit?.attributes.href).toBe("https://unsplash.com/@ansel");

    const other = parsePage(renderDayPage(NEWEST, meta({ source: "rijks" }), POSITION, ORIGIN));
    expect(byName(other, "dd").map(textOf)).toContain("rijks");
  });

  it("escapes hostile metadata and drops links that are not http(s)", () => {
    const html = renderDayPage(
      NEWEST,
      meta({
        title: `<script>alert(1)</script> & "quotes"`,
        artist: `</cite><img src=x onerror=alert(1)>`,
        source_url: "javascript:alert(1)",
        license_url: "data:text/html,<b>",
        photographer_url: "file:///etc/passwd",
        style_source_url: "vbscript:x",
      }),
      POSITION,
      ORIGIN,
    );
    const page = parsePage(html);

    expect(html).not.toMatch(/<script|<img src=x|javascript:|data:text|file:|vbscript:/);
    expect(textOf(one(page, "h1"))).toBe(`<script>alert(1)</script> & "quotes"`);
    expect(byName(page, "img")).toHaveLength(1);
    for (const a of byName(page, "a")) expect(a.attributes.href).toMatch(/^(\/|https:\/\/)/);
  });

  it("renders a day whose metadata is empty or wrong-typed", () => {
    const empty = parsePage(renderDayPage(NEWEST, {}, POSITION, ORIGIN));
    expect(textOf(one(empty, "h1"))).toBe("Untitled");
    expect(one(empty, "img").attributes.alt).toBe("Artwork");
    expect(byName(empty, "dl")).toHaveLength(0);

    const odd = parsePage(
      renderDayPage(
        NEWEST,
        { title: 1889, artist: ["Monet"], license: { id: "CC0" }, variants: [null, { type: "stylized", width: "3736" }] } as unknown as FeedMetadata,
        POSITION,
        ORIGIN,
      ),
    );
    expect(textOf(one(odd, "h1"))).toBe("1889");
    expect(one(odd, "img").attributes).not.toHaveProperty("width");
    expect(byName(odd, "dt").map(textOf)).toEqual([]);
  });
});

describe("renderMissingPage", () => {
  it("names the missing day, the archive's span and the nearest days", () => {
    const page = parsePage(renderMissingPage(GAP, { oldest: OLDEST, newest: NEWEST, prev: OLDEST, next: PREV }, "missing"));
    expect(textOf(one(page, "h1"))).toBe("No artwork for November 6, 2026");
    expect(byName(page, "p").map(textOf)).toContain(
      "Nothing was published that day. The archive runs from November 5, 2026 to November 8, 2026.",
    );
    expect(one(page, "input").attributes).not.toHaveProperty("value");
    const rel = byName(page, "a").filter((a) => a.attributes.rel).map((a) => a.attributes.href);
    expect(rel).toEqual([`/?date=${OLDEST}`, `/?date=${PREV}`]);
  });

  it("has no picker when nothing is published", () => {
    const page = parsePage(renderMissingPage(null, null, "empty"));
    expect(textOf(one(page, "h1"))).toBe("No artwork yet");
    expect(byName(page, "form")).toHaveLength(0);
    expect(byName(page, "nav")).toHaveLength(0);
  });
});

describe("GET /", () => {
  it("shows the newest day, revalidated on every use, with a strict CSP", async () => {
    const upstream = await serveArchive();
    const res = await get("/");

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
    // Not /api/today's week of stale-while-revalidate: a page reopened after
    // the tab slept showed days-old art (and a picker short of today) once.
    expect(res.headers.get("Cache-Control")).toBe("public, no-cache");
    expect(res.headers.get("Content-Security-Policy")).toBe(await pageCsp());
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("ETag")).toMatch(/^"page-[0-9a-f]{32}"$/);

    const page = parsePage(await res.text());
    expect(textOf(one(page, "h1"))).toBe("Austrian Soldiers");
    expect(one(page, "input").attributes).toMatchObject({ min: OLDEST, max: NEWEST, value: NEWEST });
    // The date index and the one day's metadata: nothing else.
    expect(upstream.requested.filter((u) => u.endsWith("/metadata.json"))).toEqual([
      expect.stringContaining(`art-${NEWEST}/metadata.json`),
    ]);
  });

  it("shows the day the picker submits, and an empty submission as the newest", async () => {
    await serveArchive();
    const picked = parsePage(await (await get(`/?date=${PREV}`)).text());
    expect(textOf(one(picked, "h1"))).toBe(`Day ${PREV}`);
    expect(one(picked, "input").attributes.value).toBe(PREV);

    const blank = await get("/?date=");
    expect(blank.status).toBe(200);
    expect(textOf(one(parsePage(await blank.text()), "h1"))).toBe("Austrian Soldiers");
  });

  it("distinguishes an invalid date from an empty archive", async () => {
    serve(new Map());
    const invalid = await get("/?date=2026-02-30");
    expect(invalid.status).toBe(400);
    const page = parsePage(await invalid.text());
    expect(textOf(one(page, "h1"))).toBe("That isn't a date");
    expect(byName(page, "nav")).toHaveLength(0);
    expect(byName(page, "p").map(textOf)).toContain("Give a date in YYYY-MM-DD form.");

    for (const target of ["/", "/?date=", `/?date=${NEWEST}`]) {
      const empty = await get(target);
      expect(empty.status).toBe(404);
      expect(textOf(one(parsePage(await empty.text()), "h1"))).toBe("No artwork yet");
    }
  });

  it("answers a day that was never published with a 404 page, without reading any metadata", async () => {
    const upstream = await serveArchive();
    const res = await get(`/?date=${GAP}`);

    expect(res.status).toBe(404);
    expect(res.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(textOf(one(parsePage(await res.text()), "h1"))).toBe("No artwork for November 6, 2026");
    expect(upstream.requested.some((u) => u.endsWith("/metadata.json"))).toBe(false);
    expect(upstream.requested.some((u) => u.includes(`art-${GAP}`))).toBe(false);
  });

  it.each([
    ["not a date", "garbage"],
    ["an impossible day", "2026-02-30"],
    ["markup", "<script>alert(1)</script>"],
    ["a far-future day", "9999-12-31"],
  ])("answers %s with a 400 or 404 page that does not echo it", async (_, value) => {
    const upstream = await serveArchive();
    const res = await get(`/?date=${encodeURIComponent(value)}`);
    const html = await res.text();

    expect([400, 404]).toContain(res.status);
    expect(html).not.toContain(value);
    parsePage(html);
    expect(upstream.requested.some((u) => u.endsWith("/metadata.json"))).toBe(false);
  });

  it("revalidates from the date index alone", async () => {
    await serveArchive();
    const first = await get("/");
    const etag = first.headers.get("ETag")!;

    const upstream = await serveArchive();
    const again = await get("/", { headers: { "If-None-Match": etag } });
    expect(again.status).toBe(304);
    expect(again.headers.get("ETag")).toBe(etag);
    expect(again.headers.get("Cache-Control")).toBe(first.headers.get("Cache-Control"));
    expect(upstream.requested.some((u) => u.endsWith("/metadata.json"))).toBe(false);
  });

  it("changes its ETag when a new day changes the page's links", async () => {
    await serveArchive();
    const before = (await get(`/?date=${PREV}`)).headers.get("ETag");
    const after = await publish([
      ...DATES.map((date, i) => ({ date, dates: DATES.slice(0, i + 1), assets: { "metadata.json": "{}" } })),
      { date: "2026-11-09", dates: [...DATES, "2026-11-09"], assets: { "metadata.json": "{}" } },
    ]);
    vi.setSystemTime(Date.parse("2026-11-09T12:00:00Z"));
    vi.stubGlobal("caches", { default: new FakeCache() });
    serve(after);
    // PREV's neighbours are the same, but its picker now ends on 2026-11-09.
    expect((await get(`/?date=${PREV}`)).headers.get("ETag")).not.toBe(before);
  });

  it("answers HEAD with the GET headers and no body", async () => {
    await serveArchive();
    const getRes = await get("/");
    const head = await get("/", { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
    for (const name of ["Content-Type", "Cache-Control", "ETag", "Content-Security-Policy"]) {
      expect(head.headers.get(name), name).toBe(getRes.headers.get(name));
    }
  });

  it("matches GET 404 on HEAD and If-None-Match when a listed day lacks metadata", async () => {
    const partial = await publish([
      { date: OLDEST, dates: [OLDEST], assets: { "metadata.json": "{}" } },
      { date: PREV, dates: [OLDEST, PREV], assets: { "stylized.jpg": "s" } },
      { date: NEWEST, dates: DATES, assets: { "metadata.json": "{}" } },
    ]);
    serve(partial);

    const full = await get(`/?date=${PREV}`);
    expect(full.status).toBe(404);
    expect(full.headers.get("Cache-Control")).toBe("no-store");
    expect(full.headers.get("ETag")).toBeNull();

    const head = await get(`/?date=${PREV}`, { method: "HEAD" });
    expect(head.status).toBe(404);
    expect(await head.text()).toBe("");
    for (const name of ["Content-Type", "Cache-Control", "ETag", "Content-Security-Policy"]) {
      expect(head.headers.get(name), name).toBe(full.headers.get(name));
    }

    const conditional = await get(`/?date=${PREV}`, { headers: { "If-None-Match": "*" } });
    expect(conditional.status).toBe(404);
    expect(conditional.headers.get("Cache-Control")).toBe("no-store");
    expect(conditional.headers.get("ETag")).toBeNull();
  });

  it("renders a day whose metadata does not parse", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await serveArchive("{not json");
    const res = await get("/");
    expect(res.status).toBe(200);
    expect(textOf(one(parsePage(await res.text()), "h1"))).toBe("Untitled");
  });

  it("shows a 404 page with no picker before anything is published", async () => {
    serve(new Map());
    const res = await get("/");
    expect(res.status).toBe(404);
    expect(textOf(one(parsePage(await res.text()), "h1"))).toBe("No artwork yet");
  });

  it.each([
    ["a GitHub error", () => new Response("busy", { status: 502 })],
    ["a network failure", () => Promise.reject(new TypeError("fetch failed"))],
  ])("answers %s with an HTML page, not the API's JSON, and stores nothing", async (_, upstream) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal("fetch", vi.fn(upstream));
    for (const target of ["/", `/?date=${PREV}`, "/?date=%3Cscript%3E"]) {
      const res = await get(target);
      expect(res.status, target).toBe(503);
      expect(res.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      expect(res.headers.get("Retry-After")).toBe("60");
      expect(res.headers.get("Content-Security-Policy")).toBe(await pageCsp());
      const html = await res.text();
      const page = parsePage(html);
      expect(textOf(one(page, "h1"))).toBe("The artwork can't be loaded right now");
      // The retry link is the day asked for when it is a date, else the newest; never the raw query.
      const retry = target === `/?date=${PREV}` ? dayHref(PREV) : "/";
      expect(html).toContain(`<a href="${retry}">Try again</a>`);
      expect(html).not.toMatch(/<script|%3C/i);
    }
    const head = await get("/", { method: "HEAD" });
    expect(head.status).toBe(503);
    expect(await head.text()).toBe("");
  });

  it("answers a bad ASSETS_REPO with the HTML 503 page, not JSON", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const badEnv = { ...env(), ASSETS_REPO: "" };
    const res = await worker.fetch(new Request(`${ORIGIN}/?date=${PREV}`), badEnv);
    expect(res.status).toBe(503);
    expect(res.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("Retry-After")).toBe("60");
    expect(res.headers.get("Content-Security-Policy")).toBe(await pageCsp());
    const html = await res.text();
    expect(textOf(one(parsePage(html), "h1"))).toBe("The artwork can't be loaded right now");
    expect(html).toContain(`<a href="${dayHref(PREV)}">Try again</a>`);

    const head = await worker.fetch(new Request(`${ORIGIN}/`, { method: "HEAD" }), badEnv);
    expect(head.status).toBe(503);
    expect(head.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
    expect(await head.text()).toBe("");
  });

  it("shows the day once storage answers again", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal("fetch", vi.fn(async () => new Response("busy", { status: 503 })));
    expect((await get("/")).status).toBe(503);
    await serveArchive();
    const res = await get("/");
    expect(res.status).toBe(200);
    expect(textOf(one(parsePage(await res.text()), "h1"))).toBe("Austrian Soldiers");
  });

  it("still refuses other methods", async () => {
    await serveArchive();
    const res = await get("/", { method: "POST", body: "x" });
    expect(res.status).toBe(405);
    expect(res.headers.get("Allow")).toBe("GET, HEAD, OPTIONS");
  });
});
