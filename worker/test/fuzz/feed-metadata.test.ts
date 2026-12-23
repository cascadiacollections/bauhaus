/**
 * Fuzzing the feed over a day's metadata.json as the publisher stored it:
 * any JSON object for the renderer, and any bytes at all through the route.
 * The example tests for the same shapes, and why they matter, are in
 * test/feed-metadata.test.ts.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { buildAtomFeed, type FeedEntryInput } from "../../src/feed";
import { fc, FUZZ_TIMEOUT, runs } from "./config";
import { CONTENT_ELEMENTS, children, entries, FEED_DAYS, feedWith, text } from "./feed-fixture";
import { FakeCache } from "./github";
import { parseHtmlFragment, parseXml } from "./markup";

const { D, PREV, ORIGIN } = FEED_DAYS;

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

  it("renders a well-formed entry for any metadata object", { timeout: FUZZ_TIMEOUT }, async () => {
    await fc.assert(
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
