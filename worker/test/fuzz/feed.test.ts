/**
 * Fuzzing the Atom feed renderer.
 *
 * Every string it prints comes from a day's metadata JSON, which in turn comes
 * from museum and photo APIs: titles with markup in them, control characters,
 * unpaired surrogates, URLs of any scheme. One unescaped character breaks the
 * document for every subscriber, and the entry body is HTML that readers
 * render, so the properties here are: the document always parses under a
 * strict reader, text survives the round trip unchanged, and metadata can add
 * neither elements nor non-http(s) links to the entry body.
 */

import { describe, expect, it } from "vitest";

import {
  buildAtomFeed,
  canonicalOrigin,
  entryContent,
  entryTimestamp,
  entryTitle,
  escapeXml,
  feedEtag,
  feedUpdated,
  type FeedEntryInput,
  type FeedMetadata,
} from "../../src/feed";
import { fc, FUZZ_TIMEOUT } from "./config";
import { parseHtmlFragment, parseXml, type Element } from "./markup";

const DAY_MS = 86_400_000;
const ORIGIN = "https://bauhaus.example";

/** What a client receives: the string as UTF-8, where an unpaired surrogate becomes U+FFFD. */
function onTheWire(text: string): string {
  return new TextDecoder().decode(new TextEncoder().encode(text));
}

/** XML 1.0 cannot carry these at all, so the renderer is expected to drop them. */
const stripUnrepresentable = (text: string) => text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g, "");

/** How a metadata string should read once it has been through the feed. */
const delivered = (text: string) => onTheWire(stripUnrepresentable(text));

// ---------------------------------------------------------------------------
// Generators
// ---------------------------------------------------------------------------

/** Text chosen to break escaping: markup, entities, control characters, surrogates. */
const hostileText = fc
  .array(
    fc.oneof(
      {
        weight: 3,
        arbitrary: fc.constantFrom(
          " ", "]]>", "<![CDATA[", "<script>alert(1)</script>", '"><img src=x onerror=alert(1)>', "&", "&amp;",
          "&#0;", "&lt;", "'", '"', "\u0000", "\u0008\u000b\u000c\u001f", "￾￿", "\ud800", "\udfff",
          "a\ud83db", "😀", "‮", "\r\n", "\t", "\u0085 ", "-->", "<?xml?>", "</content></entry>",
          "javascript:alert(1)", "constructor", "__proto__", "met", "artic", "unsplash", "—", "é",
        ),
      },
      { weight: 2, arbitrary: fc.string({ maxLength: 20 }) },
      { weight: 1, arbitrary: fc.string({ unit: "binary", maxLength: 10 }) },
      // Raw UTF-16 code units, so unpaired surrogates turn up in any position.
      { weight: 1, arbitrary: fc.array(fc.integer({ min: 0, max: 0xffff }), { maxLength: 8 }).map((u) => String.fromCharCode(...u)) },
    ),
    { maxLength: 3 },
  )
  .map((parts) => parts.join(""));

const link = fc.oneof(
  { weight: 2, arbitrary: fc.webUrl({ withQueryParameters: true, withFragments: true }) },
  {
    weight: 2,
    arbitrary: fc.constantFrom(
      "javascript:alert(1)", "JaVaScRiPt:alert(1)", " javascript:alert(1)", "data:text/html,<script>1</script>",
      "//evil.example/x", "https://exa mple.com", "http://[::1]/", 'HTTPS://EXAMPLE.COM/a b?c="d"&e=<f>#\'g',
      "https://example.com/\u0000", "ftp://example.com/x", "file:///etc/passwd", "https://user:pass@example.com/",
      "vbscript:x", "https://", "https://example.com/]]>", "http://example.com/?q=%22%3E%3Cscript%3E",
    ),
  },
  { weight: 1, arbitrary: hostileText },
);

/** A calendar date, as the storage layer guarantees (isCalendarDate). */
const date = fc.integer({ min: 0, max: 30000 }).map((n) => new Date(n * DAY_MS).toISOString().slice(0, 10));

const generatedAt = (day: string) => {
  const midnight = Date.parse(`${day}T00:00:00Z`);
  return fc.oneof(
    // Inside, at the edges of, and outside the two-day window the renderer trusts.
    fc.integer({ min: -3 * DAY_MS, max: 3 * DAY_MS }).map((offset) => new Date(midnight + offset).toISOString()),
    fc.constantFrom(-1, 0, 1, 2 * DAY_MS - 1, 2 * DAY_MS).map((offset) => new Date(midnight + offset).toISOString()),
    fc.integer({ min: 0, max: 86_399 }).map((s) => `${day}T${new Date(s * 1000).toISOString().slice(11, 19)}+00:00`),
    fc.constantFrom("", "yesterday", "0", "-1", "Infinity", `${day}`, `${day}T25:00:00Z`, "+275760-09-13T00:00:00.001Z"),
    hostileText,
  );
};

const dimension = fc.oneof(
  { weight: 3, arbitrary: fc.integer({ min: 1, max: 20000 }) },
  { weight: 1, arbitrary: fc.double() },
);

const metadataFor = (day: string): fc.Arbitrary<FeedMetadata> =>
  fc.record(
    {
      published_date: fc.constant(day),
      generated_at: generatedAt(day),
      title: hostileText,
      artist: hostileText,
      date: fc.oneof(hostileText, fc.constant(day)),
      source: fc.oneof(fc.constantFrom("met", "artic", "unsplash"), hostileText),
      source_url: link,
      photographer: hostileText,
      photographer_url: link,
      license: hostileText,
      license_url: link,
      style_artist: hostileText,
      style_title: hostileText,
      style_source_url: link,
      variants: fc.array(
        fc.record({ type: fc.oneof(fc.constantFrom("stylized", "original"), hostileText), width: dimension, height: dimension }, { requiredKeys: [] }),
        { maxLength: 3 },
      ),
    },
    { requiredKeys: [] },
  );

const entry: fc.Arbitrary<FeedEntryInput> = date.chain((day) => metadataFor(day).map((meta) => ({ date: day, meta })));

/** One to six entries on distinct days, newest first, as serveFeed passes them. */
const entries = fc
  .uniqueArray(entry, { minLength: 1, maxLength: 6, selector: (e) => e.date })
  .map((list) => list.sort((a, b) => (a.date < b.date ? 1 : -1)));

/** A clock at, before or after the entries' own dates. */
const nowFor = (list: FeedEntryInput[]) => {
  const newest = Date.parse(`${list[0].date}T00:00:00Z`);
  return fc.integer({ min: newest - 2 * DAY_MS, max: newest + 400 * DAY_MS });
};

// ---------------------------------------------------------------------------
// Properties
// ---------------------------------------------------------------------------

const child = (parent: Element, name: string) => parent.children.filter((c) => c.name === name);
const only = (parent: Element, name: string): Element => {
  const found = child(parent, name);
  expect(found, `<${parent.name}> should have exactly one <${name}>`).toHaveLength(1);
  return found[0];
};

const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const CONTENT_ELEMENTS = new Set(["figure", "img", "figcaption", "cite", "a", "p"]);

function assertHttpUrl(value: string, what: string): void {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${what} ${JSON.stringify(value)} is not an absolute URL`);
  }
  expect(["http:", "https:"], `${what} ${value}`).toContain(url.protocol);
  // Absolute as written, not only once resolved against something.
  expect(value, what).toMatch(/^https?:\/\//);
}

describe("fuzz: Atom feed", () => {
  it("escapeXml output is inert markup that decodes back to the input", () => {
    fc.assert(
      fc.property(hostileText, (text) => {
        const escaped = escapeXml(text);
        expect(escaped).not.toMatch(/[<>"']/);
        expect(escaped.replace(/&(amp|lt|gt|quot|apos);/g, "")).not.toContain("&");
        const decoded = escaped
          .replace(/&lt;/g, "<")
          .replace(/&gt;/g, ">")
          .replace(/&quot;/g, '"')
          .replace(/&apos;/g, "'")
          .replace(/&amp;/g, "&");
        expect(decoded).toBe(stripUnrepresentable(text));
      }),
    );
  });

  it("any metadata renders to a well-formed document that says what the metadata said", { timeout: FUZZ_TIMEOUT }, () => {
    fc.assert(
      fc.property(
        entries.chain((list) => fc.tuple(fc.constant(list), nowFor(list))),
        ([list, now]) => {
          const feed = parseXml(onTheWire(buildAtomFeed(list, ORIGIN, now)));

          expect(feed.name).toBe("feed");
          expect(only(feed, "id").text).toBe(`${ORIGIN}/api/feed.atom`);
          const rendered = child(feed, "entry");
          expect(rendered).toHaveLength(list.length);

          const times: number[] = [];
          rendered.forEach((node, i) => {
            const source = list[i];
            const permalink = `${ORIGIN}/api/${source.date}`;
            expect(only(node, "id").text).toBe(permalink);
            expect(only(node, "link").attributes).toEqual({ rel: "alternate", href: permalink });
            expect(only(node, "title").text).toBe(delivered(entryTitle(source)));
            expect(only(node, "title").text.trim()).not.toBe("");
            expect(only(node, "summary").text.trim()).not.toBe("");
            for (const category of child(node, "category")) expect(category.attributes.term.trim()).not.toBe("");

            // Timestamps: valid, never in the future, and stable — on the
            // entry's own day (or the next, for a late run) once that day has come.
            const published = only(node, "published").text;
            expect(published).toMatch(RFC3339);
            expect(only(node, "updated").text).toBe(published);
            const time = Date.parse(published);
            times.push(time);
            expect(time).toBeLessThanOrEqual(now);
            const midnight = Date.parse(`${source.date}T00:00:00Z`);
            if (now >= midnight) {
              expect(time).toBeGreaterThanOrEqual(midnight);
              expect(time).toBeLessThan(midnight + 2 * DAY_MS);
            }

            // The body is the fixed template and nothing else: metadata
            // contributes text and http(s) links, never an element.
            const content = only(node, "content");
            expect(content.attributes).toEqual({ type: "html" });
            const html = parseHtmlFragment(content.text, CONTENT_ELEMENTS);
            const images = html.filter((e) => e.name === "img");
            expect(images).toHaveLength(1);
            expect(images[0].attributes.src).toBe(`${permalink}?format=jpeg`);
            expect(images[0].attributes.alt.trim()).not.toBe("");
            expect(Object.keys(images[0].attributes).filter((a) => !["src", "alt", "width", "height"].includes(a))).toEqual([]);
            for (const anchor of html.filter((e) => e.name === "a")) {
              expect(Object.keys(anchor.attributes)).toEqual(["href"]);
              assertHttpUrl(anchor.attributes.href, "link");
            }
            const title = delivered(source.meta.title ?? "").replace(/\s+/g, " ").trim();
            if (title) expect(html.find((e) => e.name === "cite")?.text).toBe(title);
          });

          const updated = only(feed, "updated").text;
          expect(updated).toMatch(RFC3339);
          expect(Date.parse(updated)).toBe(Math.max(...times));
          // feedUpdated is in ms (it also drives Last-Modified); the document has seconds.
          expect(Date.parse(updated)).toBe(Math.floor(feedUpdated(list, now) / 1000) * 1000);
        },
      ),
    );
  });

  it("a document is byte-identical on every rebuild once its entries are in the past", { timeout: FUZZ_TIMEOUT }, () => {
    fc.assert(
      fc.property(entries, fc.integer({ min: 0, max: 1000 * DAY_MS }), fc.integer({ min: 0, max: 1000 * DAY_MS }), (list, a, b) => {
        const settled = Date.parse(`${list[0].date}T00:00:00Z`) + 2 * DAY_MS;
        expect(buildAtomFeed(list, ORIGIN, settled + a)).toBe(buildAtomFeed(list, ORIGIN, settled + b));
      }),
    );
  });

  it("entryTimestamp is always a real, past instant", () => {
    fc.assert(
      fc.property(
        date.chain((day) => fc.tuple(fc.constant(day), fc.option(generatedAt(day), { nil: undefined }))),
        fc.integer({ min: -DAY_MS, max: 40000 * DAY_MS }),
        ([day, generated_at], now) => {
          const time = entryTimestamp({ date: day, meta: { generated_at } }, now);
          expect(Number.isFinite(time)).toBe(true);
          expect(time).toBeLessThanOrEqual(now);
          expect(() => new Date(time).toISOString()).not.toThrow();
          expect(time).toBeLessThan(Date.parse(`${day}T00:00:00Z`) + 2 * DAY_MS);
        },
      ),
    );
  });

  it("entryContent and entryTitle agree with the document for a lone entry", () => {
    fc.assert(
      fc.property(entry, (source) => {
        const html = entryContent(source, ORIGIN);
        expect(() => parseHtmlFragment(onTheWire(html), CONTENT_ELEMENTS)).not.toThrow();
        expect(entryTitle(source)).toBe(entryTitle(source).trim());
      }),
    );
  });

  it("feedEtag is a strong validator that changes with the dates and the origin", { timeout: FUZZ_TIMEOUT }, async () => {
    const dates = fc.uniqueArray(date, { minLength: 1, maxLength: 30 });
    const origin = fc.constantFrom("https://bauhaus.example", "https://api.example", "https://bauhaus.example:8443");
    await fc.assert(
      fc.asyncProperty(dates, origin, dates, origin, async (datesA, originA, datesB, originB) => {
        const a = await feedEtag(datesA, originA);
        expect(a).toMatch(/^"feed-[0-9a-f]{32}"$/);
        expect(await feedEtag([...datesA], originA)).toBe(a);
        const same = originA === originB && datesA.join() === datesB.join();
        expect((await feedEtag(datesB, originB)) === a).toBe(same);
      }),
    );
  });

  it("canonicalOrigin is always the https origin of the request's host", () => {
    fc.assert(
      fc.property(fc.webUrl({ withQueryParameters: true }), (address) => {
        const url = new URL(address);
        const origin = canonicalOrigin(url);
        expect(origin).toBe(`https://${url.host}`);
        expect(new URL(origin).origin).toBe(origin);
      }),
    );
  });
});
