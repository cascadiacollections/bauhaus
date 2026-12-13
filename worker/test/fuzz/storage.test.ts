/**
 * Fuzzing the storage adapter: key parsing, and reading release metadata that
 * is not what the publisher would have written.
 *
 * objects.json and dates.json are downloaded over the network and parsed on
 * every request. Whatever they contain, the adapter must answer with an
 * object, a miss, or a StorageError (which index.ts turns into a 503) — and
 * nothing in them may change which host or repository the Worker downloads
 * from.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

import { dateFromMetadataKey } from "../../src/index";
import { GitHubReleasesBucket, isCalendarDate, locateKey, StorageError } from "../../src/storage";
import { fc, FUZZ_TIMEOUT } from "./config";
import { DOWNLOAD_BASE, IMMUTABLE, REPO, serve, UPSTREAM_URL } from "./github";

const TODAY = "2026-11-08";
const NOW = () => new Date(`${TODAY}T12:00:00Z`);

afterEach(() => {
  vi.unstubAllGlobals();
});

const pad = (n: number, width: number) => String(n).padStart(width, "0");

/** Year, month and day numbers, valid or not, as a YYYY-MM-DD-shaped string. */
const dateShaped = fc
  .tuple(fc.integer({ min: 0, max: 9999 }), fc.integer({ min: 0, max: 14 }), fc.integer({ min: 0, max: 33 }))
  .map(([y, m, d]) => ({ y, m, d, text: `${pad(y, 4)}-${pad(m, 2)}-${pad(d, 2)}` }));

function daysInMonth(y: number, m: number): number {
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  return [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1] ?? 0;
}

const keyPrefix = fc.constantFrom("originals", "stylized", "metadata", "manifests");
const keyExtension = fc.constantFrom("jpg", "avif", "webp", "json", "json.sig", "progressive.jpg", "stripped.jpg");

const anyKey = fc.oneof(
  fc.tuple(keyPrefix, dateShaped, keyExtension).map(([p, d, e]) => `${p}/${d.text.replaceAll("-", "/")}.${e}`),
  fc.constantFrom(
    "latest.json", "objects.json", "dates.json", "", "/", "metadata/", "metadata/2026/11/08", "metadata/2026/11/08.",
    "metadata/2026/11/08.json/x", "metadata/../latest.json", "stylized/2026/11/08.jpg\n", "stylized/２０２６/11/08.jpg",
    "originals/2026/11/08/../../../x.jpg", "__proto__", "constructor",
  ),
  fc.string({ maxLength: 30 }),
);

describe("fuzz: storage keys", () => {
  it("locateKey maps a key to its day release or to nothing, and never throws", () => {
    fc.assert(
      fc.property(anyKey, (key) => {
        const location = locateKey(key);
        const metadataDate = dateFromMetadataKey(key);
        if (location === null || location.kind === "latest") {
          expect(location === null ? key !== "latest.json" : key === "latest.json").toBe(true);
          // The archive never lists a key storage could not serve.
          expect(metadataDate).toBeNull();
          return;
        }
        expect(location.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        expect(location.tag).toBe(`art-${location.date}`);
        // The key is exactly prefix/YYYY/MM/DD.ext: no extra or dot segments.
        expect(key.split("/")).toHaveLength(4);
        expect(key).toContain(`/${location.date.replaceAll("-", "/")}.`);
        if (metadataDate !== null) expect(metadataDate).toBe(location.date);
      }),
    );
  });

  it("isCalendarDate accepts exactly the days that exist", () => {
    fc.assert(
      fc.property(dateShaped, ({ y, m, d, text }) => {
        expect(isCalendarDate(text)).toBe(m >= 1 && m <= 12 && d >= 1 && d <= daysInMonth(y, m));
      }),
    );
    fc.assert(
      fc.property(fc.string({ maxLength: 14 }), (text) => {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) expect(isCalendarDate(text)).toBe(false);
      }),
    );
  });
});

// ---------------------------------------------------------------------------
// Hostile release metadata
// ---------------------------------------------------------------------------

const hostileScalar = fc.oneof(
  fc.constantFrom<unknown>(null, true, 0, -1, 1e308, "", " ", "..", "../x", "a/b", "a?b=c", "a#b", "%2e%2e", ".hidden", "-x"),
  fc.constantFrom<unknown>("stylized.jpg", "metadata.json", "objects.json", "x".repeat(300), "https://evil.example/x", "\u0000"),
  fc.string({ maxLength: 12 }),
  fc.integer(),
);

/** An objects.json entry with any field possibly replaced by something else. */
const objectEntry = fc.record(
  {
    asset: fc.oneof({ weight: 2, arbitrary: fc.constantFrom("stylized.jpg", "metadata.json", "missing.jpg") }, hostileScalar),
    etag: fc.oneof({ weight: 2, arbitrary: fc.constantFrom("ab12", "0".repeat(64)) }, hostileScalar),
    size: fc.oneof(fc.nat(), hostileScalar),
    contentType: fc.oneof(fc.constant("image/jpeg"), hostileScalar),
    cacheControl: fc.oneof(fc.constant(IMMUTABLE), hostileScalar),
    uploaded: fc.oneof(fc.constant("2026-11-08T04:05:06Z"), hostileScalar),
  },
  { requiredKeys: [] },
);

const realKeys = ["stylized/2026/11/08.jpg", "metadata/2026/11/08.json", "originals/2026/11/08.jpg"];

/** objects.json as text: a plausible map with hostile entries, any JSON value, or not JSON. */
const objectsJson = fc.oneof(
  {
    weight: 4,
    arbitrary: fc
      .dictionary(fc.oneof(fc.constantFrom(...realKeys, "__proto__"), fc.string({ maxLength: 8 })), fc.oneof(objectEntry, fc.jsonValue({ maxDepth: 1 })), { maxKeys: 5 })
      .map((value) => JSON.stringify(value)),
  },
  { weight: 1, arbitrary: fc.json({ maxDepth: 2 }) },
  { weight: 1, arbitrary: fc.string({ maxLength: 20 }) },
);

const datesJson = fc.oneof(
  {
    weight: 3,
    arbitrary: fc
      .array(fc.oneof(dateShaped.map((d) => d.text as unknown), fc.constantFrom<unknown>(TODAY, "2026-11-07"), hostileScalar), { maxLength: 8 })
      .map((dates) => JSON.stringify({ dates })),
  },
  { weight: 1, arbitrary: fc.json({ maxDepth: 2 }) },
  { weight: 1, arbitrary: fc.string({ maxLength: 20 }) },
);

async function settle<T>(promise: Promise<T>): Promise<{ value: T } | { error: unknown }> {
  return promise.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
}

describe("fuzz: GitHubReleasesBucket over malformed release metadata", () => {
  it("head, get and list answer or raise StorageError, and only ever download this repo's release assets", { timeout: FUZZ_TIMEOUT }, async () => {
    await fc.assert(
      fc.asyncProperty(
        objectsJson,
        fc.option(datesJson, { nil: undefined }),
        fc.oneof(fc.constantFrom(...realKeys, "latest.json"), anyKey),
        async (objects, dates, key) => {
          const base = `${DOWNLOAD_BASE}/art-${TODAY}`;
          const files = new Map<string, string>([
            [`${base}/objects.json`, objects],
            [`${base}/stylized.jpg`, "jpeg bytes"],
            [`${base}/metadata.json`, "{}"],
          ]);
          if (dates !== undefined) files.set(`${base}/dates.json`, dates);
          const upstream = serve(files);
          const bucket = new GitHubReleasesBucket({ ASSETS_REPO: REPO }, undefined, NOW);

          const head = await settle(bucket.head(key));
          const got = await settle(bucket.get(key));
          const listed = await settle(bucket.list({ prefix: "metadata/" }));

          for (const outcome of [head, got, listed]) {
            if ("error" in outcome) expect(outcome.error).toBeInstanceOf(StorageError);
          }
          for (const url of upstream.requested) expect(url).toMatch(UPSTREAM_URL);

          // head and get agree on whether the key exists, unless the listed
          // asset itself is missing from the release.
          if ("value" in head && "value" in got && got.value !== null) {
            expect(head.value).not.toBeNull();
            expect(got.value.key).toBe(key);
            expect(got.value.httpEtag).toBe(head.value!.httpEtag);
            if (key !== "latest.json") expect(got.value.httpEtag).toMatch(/^"[0-9a-f]+"$/);
          }
          if ("error" in head) expect("error" in got).toBe(true);

          if ("value" in listed) {
            const keys = listed.value.objects.map((o) => o.key);
            expect(listed.value.truncated).toBe(false);
            expect(keys).toEqual([...new Set(keys)].sort());
            const listedDates = keys.map(dateFromMetadataKey);
            for (const date of listedDates) expect(date !== null && isCalendarDate(date)).toBe(true);
            // The day the probe found is always in its own archive.
            expect(listedDates).toContain(TODAY);
          }
        },
      ),
    );
  });
});
