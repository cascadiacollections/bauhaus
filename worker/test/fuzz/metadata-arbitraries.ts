/**
 * Day metadata as museum and photo APIs could have produced it, for the
 * renderers' fuzz tests (the Atom feed and the day viewer).
 */

import { type FeedMetadata } from "../../src/feed";
import { fc } from "./config";

export const DAY_MS = 86_400_000;

/** Text chosen to break escaping: markup, entities, control characters, surrogates. */
export const hostileText = fc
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

export const link = fc.oneof(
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
export const date = fc.integer({ min: 0, max: 30000 }).map((n) => new Date(n * DAY_MS).toISOString().slice(0, 10));

export const generatedAt = (day: string) => {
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

export const metadataFor = (day: string): fc.Arbitrary<FeedMetadata> =>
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
