/**
 * The feed over metadata that came back partial or malformed.
 *
 * A day's metadata.json is written once from museum and photo API records and
 * never rewritten, and the feed covers the newest 30 days. So one day with a
 * field of the wrong type, or a file that does not parse, used to fail every
 * feed request (a 503) until that day aged out a month later. The feed now
 * renders such a day with whatever it can use, and a read that fails part-way
 * still fails the request, because the feed's ETag would otherwise pin the
 * detail-less entry in readers.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { buildAtomFeed, type FeedEntryInput } from "../src/feed";
import worker from "../src/index";
import { fc, FUZZ_TIMEOUT, runs } from "./fuzz/config";
import { DOWNLOAD_BASE, FakeCache, publish, REPO, serve } from "./fuzz/github";
import { parseHtmlFragment, parseXml, type Element } from "./fuzz/markup";

const D = "2026-11-08";
const PREV = "2026-11-07";
const ORIGIN = "https://bauhaus.example";
const CONTENT_ELEMENTS = new Set(["figure", "img", "figcaption", "cite", "a", "p"]);

const env = () => ({
  ASSETS_REPO: REPO,
  WEB_VITALS: {} as AnalyticsEngineDataset,
  WEB_ERRORS: {} as AnalyticsEngineDataset,
  ALLOWED_ORIGINS: "",
});

const children = (parent: Element, name: string) => parent.children.filter((c) => c.name === name);
const text = (parent: Element, name: string) => children(parent, name)[0]?.text;

/** GET /api/feed.atom with PREV well formed and D's metadata.json as `metadata`. */
async function feedWith(metadata: string | Uint8Array): Promise<Response> {
  serve(
    await publish([
      { date: PREV, assets: { "metadata.json": JSON.stringify({ title: "Haystacks", artist: "Monet" }) }, dates: [PREV] },
      { date: D, assets: { "metadata.json": metadata }, dates: [D, PREV] },
    ]),
  );
  return worker.fetch(new Request(`${ORIGIN}/api/feed.atom`), env());
}

/** The feed's entries by id; every entry's HTML body must parse with only the template's elements. */
async function entries(res: Response): Promise<Map<string, Element>> {
  expect(res.status).toBe(200);
  const feed = parseXml(await res.text());
  const out = new Map<string, Element>();
  for (const entry of children(feed, "entry")) {
    parseHtmlFragment(text(entry, "content"), CONTENT_ELEMENTS);
    out.set(text(entry, "id"), entry);
  }
  return out;
}

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse(`${D}T12:00:00Z`), toFake: ["Date"] });
  vi.stubGlobal("caches", { default: new FakeCache() });
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("feed over malformed metadata", () => {
  it.each([
    ["a number title", { title: 1889, artist: "Monet" }, "1889 — Monet"],
    ["a list of artists", { title: "Water Lilies", artist: ["Monet", "Studio"] }, "Water Lilies"],
    ["an object title", { title: { en: "Water Lilies" }, artist: "Monet" }, "Monet"],
    ["a boolean source", { title: "Water Lilies", source: true }, "Water Lilies"],
    ["variants as an object", { title: "Water Lilies", variants: { type: "stylized", width: 1, height: 1 } }, "Water Lilies"],
    ["a null variant", { title: "Water Lilies", variants: [null, 3, { type: "stylized", width: 640, height: 480 }] }, "Water Lilies"],
    ["a number link", { title: "Water Lilies", source_url: 5, license_url: ["https://x.example"] }, "Water Lilies"],
    // Found by fuzzing: Date.parse converts its argument, and this object cannot be converted.
    ["an unconvertible generated_at", { title: "Water Lilies", generated_at: { toString: null } }, "Water Lilies"],
    ["every field null", { title: null, artist: null, source: null, variants: null, generated_at: null }, `Bauhaus for ${D}`],
  ])("renders a day with %s", async (_name, metadata, title) => {
    const byId = await entries(await feedWith(JSON.stringify(metadata)));

    expect(text(byId.get(`${ORIGIN}/api/${D}`)!, "title")).toBe(title);
    expect(text(byId.get(`${ORIGIN}/api/${PREV}`)!, "title")).toBe("Haystacks — Monet");
  });

  it("keeps the size of the stylized variant it can read", async () => {
    const res = await feedWith(JSON.stringify({ variants: [null, { type: "stylized", width: 640, height: 480 }] }));
    const content = text((await entries(res)).get(`${ORIGIN}/api/${D}`)!, "content");
    expect(content).toContain('width="640" height="480"');
  });

  it.each([
    ["truncated JSON", '{"title": "Water Li'],
    ["an empty file", ""],
    ["JSON null", "null"],
    ["a JSON list", '[{"title": "Water Lilies"}]'],
    ["a JSON string", '"Water Lilies"'],
    ["bytes that are not UTF-8", new Uint8Array([0xff, 0xfe, 0x00, 0x7b])],
  ])("keeps a day whose metadata is %s, with no details", async (_name, metadata) => {
    const byId = await entries(await feedWith(metadata));

    expect([...byId.keys()]).toEqual([`${ORIGIN}/api/${D}`, `${ORIGIN}/api/${PREV}`]);
    const entry = byId.get(`${ORIGIN}/api/${D}`)!;
    expect(text(entry, "title")).toBe(`Bauhaus for ${D}`);
    expect(text(entry, "published")).toBe(`${D}T00:00:00Z`);
    expect(console.error).toHaveBeenCalledWith(`metadata for ${D} is not a JSON object`);
  });

  it("still fails the request when the metadata download breaks part-way", async () => {
    const files = await publish([
      { date: PREV, assets: { "metadata.json": "{}" }, dates: [PREV] },
      { date: D, assets: { "metadata.json": '{"title": "Water Lilies"}' }, dates: [D, PREV] },
    ]);
    const broken = `${DOWNLOAD_BASE}/art-${D}/metadata.json`;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === broken) {
          return new Response(
            new ReadableStream({
              start(c) {
                c.enqueue(new TextEncoder().encode('{"title": "Wat'));
                c.error(new TypeError("terminated"));
              },
            }),
          );
        }
        const body = files.get(url);
        return body ? new Response(body.slice()) : new Response("Not Found", { status: 404 });
      }),
    );

    const res = await worker.fetch(new Request(`${ORIGIN}/api/feed.atom`), env());

    expect(res.status).toBe(503);
  });

  it("serves the metadata endpoint unchanged, however malformed", async () => {
    await feedWith('{"title": 1889');
    const res = await worker.fetch(new Request(`${ORIGIN}/api/${D}.json`), env());
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('{"title": 1889');
  });
});

describe("fuzz: feed over any metadata JSON", () => {
  const field = fc.oneof(
    { weight: 2, arbitrary: fc.string({ maxLength: 12 }) },
    { weight: 1, arbitrary: fc.jsonValue({ maxDepth: 2 }) },
  );
  const metadata = fc.oneof(
    {
      weight: 4,
      arbitrary: fc.record(
        {
          title: field,
          artist: field,
          photographer: field,
          date: field,
          source: fc.oneof(fc.constantFrom("met", "artic", "unsplash", "constructor"), field),
          source_url: field,
          photographer_url: field,
          license: field,
          license_url: field,
          style_artist: field,
          style_title: field,
          style_source_url: field,
          generated_at: field,
          variants: fc.oneof(fc.array(fc.jsonValue({ maxDepth: 1 }), { maxLength: 3 }), fc.jsonValue({ maxDepth: 1 })),
        },
        { requiredKeys: [] },
      ),
    },
    // loadFeedEntries hands the renderer an object; any object at all.
    { weight: 1, arbitrary: fc.dictionary(fc.string({ maxLength: 8 }), fc.jsonValue({ maxDepth: 2 }), { maxKeys: 4 }) },
  );

  it("renders a well-formed entry for any metadata object", { timeout: FUZZ_TIMEOUT }, () => {
    fc.assert(
      fc.property(metadata, (meta) => {
        const entry = { date: D, meta } as unknown as FeedEntryInput;
        const feed = parseXml(buildAtomFeed([entry], ORIGIN, Date.parse(`${D}T12:00:00Z`)));
        const [node] = children(feed, "entry");
        expect(text(node, "id")).toBe(`${ORIGIN}/api/${D}`);
        expect(text(node, "title").trim()).not.toBe("");
        parseHtmlFragment(text(node, "content"), CONTENT_ELEMENTS);
        // A string or number field is still said; anything else is left out.
        const m = meta as Record<string, unknown>;
        const title = typeof m.title === "string" ? m.title : typeof m.title === "number" ? String(m.title) : "";
        if (/^[A-Za-z0-9 ]*[A-Za-z0-9][A-Za-z0-9 ]*$/.test(title)) {
          expect(text(node, "title").startsWith(title.replace(/\s+/g, " ").trim())).toBe(true);
        }
      }),
      runs(1),
    );
  });

  it("answers 200 whatever bytes a day's metadata.json holds", { timeout: FUZZ_TIMEOUT }, async () => {
    const bytes = fc.oneof(
      metadata.map((m) => JSON.stringify(m)),
      fc.jsonValue({ maxDepth: 2 }).map((v) => JSON.stringify(v)),
      fc.string({ maxLength: 40 }),
      fc.uint8Array({ maxLength: 40 }),
    );
    await fc.assert(
      fc.asyncProperty(bytes, async (body) => {
        vi.stubGlobal("caches", { default: new FakeCache() });
        const byId = await entries(await feedWith(body));
        expect([...byId.keys()]).toEqual([`${ORIGIN}/api/${D}`, `${ORIGIN}/api/${PREV}`]);
      }),
      runs(0.25),
    );
  });
});
