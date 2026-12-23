/**
 * Fuzzing the Worker's fetch handler: arbitrary methods, paths, query strings,
 * headers and bodies, against healthy storage.
 *
 * fetch() turns any uncaught exception into a 503, so "it never throws" proves
 * nothing here. What is asserted instead is that client input alone can never
 * produce a 5xx, never makes the Worker request anything upstream but a release
 * asset of its own repository, and always gets the documented response shape.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import worker, {
  buildArchivePage,
  getAllowedOrigins,
  hasInvalidFormat,
  negotiateFormat,
  parseArchiveQuery,
  parseHttpDate,
  strippedVariantEtag,
} from "../../src/index";
import { stripJpegMetadata } from "../../src/jpeg";
import { checkDataPoint } from "./analytics";
import { fc, FUZZ_TIMEOUT, runs } from "./config";
import { FakeCache, IMMUTABLE, makeCtx, publish, serve, UPSTREAM_URL, type Bytes } from "./github";
import { JPEG_SEEDS } from "./jpeg-seeds";
import { parsePage } from "./markup";

const TODAY = "2026-11-08";
const NOW_MS = Date.parse(`${TODAY}T09:30:00Z`);
/** Published days, newest first. Each is missing something different. */
const DATES = [TODAY, "2026-11-07", "2026-11-05", "2026-10-31"];
const ALLOWED_ORIGIN = "https://kevintcoughlin.com";

const withExif = JPEG_SEEDS.get("baselineExifGpsIcc")!;
const progressive = JPEG_SEEDS.get("progressiveExifXmp")!;

function metadata(date: string): string {
  return JSON.stringify({
    date: "ca. 1889",
    published_date: date,
    generated_at: `${date}T04:01:02+00:00`,
    title: `Art <${date}> & "friends"`,
    artist: "A. Painter",
    source: "met",
    source_url: "https://www.metmuseum.org/art/collection/search/1",
    variants: [{ type: "stylized", width: 16, height: 12 }],
  });
}

let files: Map<string, Bytes>;

beforeAll(async () => {
  files = await publish([
    {
      date: DATES[0],
      dates: DATES,
      assets: {
        "original.jpg": withExif,
        "stylized.jpg": withExif,
        "stylized.avif": "avif-bytes",
        "stylized.webp": "webp-bytes",
        "stylized.progressive.jpg": progressive,
        "stylized.stripped.jpg": stripJpegMetadata(withExif),
        "metadata.json": metadata(DATES[0]),
        "metadata.json.sig": "signature",
        "manifest.json": JSON.stringify({ date: DATES[0], variants: [] }),
      },
    },
    {
      // No pre-generated stripped or progressive variant, and no AVIF.
      date: DATES[1],
      dates: DATES.slice(1),
      assets: {
        "original.jpg": withExif,
        "stylized.jpg": progressive,
        "stylized.webp": "webp-bytes",
        "metadata.json": metadata(DATES[1]),
        "manifest.json": JSON.stringify({ date: DATES[1], variants: [] }),
      },
    },
    // No original and no manifest.
    { date: DATES[2], dates: DATES.slice(2), assets: { "stylized.jpg": withExif, "metadata.json": metadata(DATES[2]) } },
    {
      date: DATES[3],
      dates: DATES.slice(3),
      assets: {
        "original.jpg": withExif,
        "stylized.jpg": withExif,
        "stylized.avif": "avif-bytes",
        "metadata.json": metadata(DATES[3]),
        "manifest.json": JSON.stringify({ date: DATES[3], variants: [] }),
      },
    },
  ]);
});

beforeEach(() => {
  vi.useFakeTimers({ now: NOW_MS, toFake: ["Date"] });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function makeEnv() {
  const vitals = vi.fn(checkDataPoint);
  const errors = vi.fn(checkDataPoint);
  return {
    env: {
      ASSETS_REPO: "cascadiacollections/bauhaus",
      WEB_VITALS: { writeDataPoint: vitals } as unknown as AnalyticsEngineDataset,
      WEB_ERRORS: { writeDataPoint: errors } as unknown as AnalyticsEngineDataset,
      ALLOWED_ORIGINS: ALLOWED_ORIGIN,
    },
    vitals,
    errors,
  };
}

// ---------------------------------------------------------------------------
// Generators
// ---------------------------------------------------------------------------

const pad = (n: number, width: number) => String(n).padStart(width, "0");

const dateLike = fc.oneof(
  { weight: 4, arbitrary: fc.constantFrom(...DATES) },
  {
    weight: 3,
    arbitrary: fc.constantFrom(
      "today", "2026-11-06", "2026-11-09", "1999-01-01", "2026-13-45", "0000-00-00", "9999-99-99",
      "2026-11-8", "26-11-08", "２０２６-11-08", "2026-11-08\n", "2026_11_08", "2026/11/08", "latest",
      "objects", "dates", "..", "%2e%2e", "2026-11-08%00", "2026-11-08;x", " 2026-11-08",
    ),
  },
  {
    weight: 1,
    arbitrary: fc
      .tuple(fc.integer({ min: 0, max: 9999 }), fc.integer({ min: 0, max: 99 }), fc.integer({ min: 0, max: 99 }))
      .map(([y, m, d]) => `${pad(y, 4)}-${pad(m, 2)}-${pad(d, 2)}`),
  },
  { weight: 1, arbitrary: fc.string({ maxLength: 12 }) },
);

const suffix = fc.constantFrom(
  "", ".json", ".manifest.json", ".json.sig", "/original", "/", "/original/", ".JSON", ".jpg", ".avif",
  ".stripped.jpg", ".json.sig.sig", "/../today", "/original/../../today.json", "%2Foriginal", "/original%00",
  "/original.json", ".json/original", "/..%2f..%2flatest.json",
);

const path = fc.oneof(
  { weight: 6, arbitrary: fc.tuple(dateLike, suffix).map(([d, s]) => `/api/${d}${s}`) },
  {
    weight: 3,
    arbitrary: fc.constantFrom(
      "/api/today", "/api/today.json", "/api/today.manifest.json", "/api/archive", "/api/feed.atom",
      "/api/health", "/api/vitals", "/api/err", "/", "/api", "/api/", "//api/today", "/API/today",
      "/api/today/", "/api/archive/", "/api/feed.atom/", "/api/latest.json", "/api/objects.json",
      "/api/dates.json", "/api/vitals/", "/api/err.json",
    ),
  },
  { weight: 1, arbitrary: fc.webPath() },
  { weight: 1, arbitrary: fc.string({ maxLength: 40 }).map((s) => `/${s}`) },
  { weight: 1, arbitrary: fc.string({ maxLength: 20 }).map((s) => `/api/${s}`) },
);

const queryKey = fc.oneof(
  { weight: 5, arbitrary: fc.constantFrom("format", "progressive", "strip", "limit", "before", "date") },
  { weight: 1, arbitrary: fc.constantFrom("FORMAT", "format[]", "", "__proto__") },
  { weight: 1, arbitrary: fc.string({ maxLength: 6 }) },
);

const queryValue = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.constantFrom(
      "avif", "webp", "jpeg", "auto", "AVIF", "Jpeg", "jpg", "png", "", "true", "TRUE", "1", "false", "0",
      "100", "1000", "1001", "-1", "1e3", "０１", "99999999999999999999", "2026-11-06", "2026-13-45", "today",
      ...DATES,
    ),
  },
  { weight: 1, arbitrary: fc.string({ maxLength: 12 }) },
);

const query = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.array(fc.tuple(queryKey, queryValue), { maxLength: 4 }).map((pairs) => {
      const text = new URLSearchParams(pairs).toString();
      return text ? `?${text}` : "";
    }),
  },
  { weight: 1, arbitrary: fc.string({ maxLength: 30 }).map((s) => `?${s}`) },
);

/** Any string a client could put in a header value. */
const headerText = fc.string({ unit: "binary-ascii", maxLength: 40 }).filter((s) => /^[\t\x20-\x7e]*$/.test(s));

const accept = fc.oneof(
  fc.constantFrom(
    "image/avif,image/webp,image/apng,*/*;q=0.8", "image/webp", "image/avif;q=0", "image/avif;q=0, image/webp;q=0.1",
    "*/*", "image/*", "IMAGE/AVIF", "image/avif;q=2", "image/avif;q=", "image/jpeg, image/avif;q=0.5", "", ",,;;",
    "image/avif;q=0.5;q=1", "text/html",
  ),
  headerText,
);

const ifNoneMatch = fc.oneof(
  fc.constantFrom("*", '""', '"x"', 'W/"x"', "W/", ",", '"a", "b"', "feed-0", '"strip-none"', '"feed-00000000000000000000000000000000"'),
  headerText,
);

const ifModifiedSince = fc.oneof(
  fc.constantFrom(
    "Sun, 08 Nov 2026 04:01:02 GMT", "Sun, 08 Nov 2026 04:01:01 GMT", "Mon, 09 Nov 2026 00:00:00 GMT",
    "Thu, 01 Jan 1970 00:00:00 GMT", "2026-11-08", "0", "-1", "Infinity", "now", "",
  ),
  headerText,
);

const headers = fc.record(
  {
    Accept: accept,
    "If-None-Match": ifNoneMatch,
    "If-Modified-Since": ifModifiedSince,
    Origin: fc.oneof(fc.constantFrom(ALLOWED_ORIGIN, "https://evil.example", "null", ""), headerText),
    "User-Agent": headerText,
    Range: fc.constantFrom("bytes=0-0", "bytes=-1", "bytes=5-1", "lines=1-2"),
    "Content-Length": fc.constantFrom("0", "4096", "4097", "-1", "abc", "1e9", "99999999999999999999"),
  },
  { requiredKeys: [] },
);

const jsonText = fc.json({ maxDepth: 3 });

const body = fc.oneof(
  { weight: 2, arbitrary: jsonText },
  { weight: 1, arbitrary: fc.string({ maxLength: 60 }) },
  { weight: 1, arbitrary: fc.uint8Array({ maxLength: 40 }) },
);

type Headers_ = Record<string, string>;

function request(method: string, target: string, headerValues: Headers_, payload?: string | Uint8Array): Request {
  const hasBody = payload !== undefined && method !== "GET" && method !== "HEAD";
  return new Request(`https://bauhaus.example${target}`, {
    method,
    headers: headerValues,
    body: hasBody ? payload : undefined,
  });
}

// ---------------------------------------------------------------------------
// The response contract
// ---------------------------------------------------------------------------

const TELEMETRY_PATHS = new Set(["/api/vitals", "/api/err"]);

/** Marker codes of a JPEG's header segments. */
function headerMarkers(bytes: Uint8Array): number[] {
  const markers: number[] = [];
  let i = 2;
  while (i + 3 < bytes.length && bytes[i] === 0xff) {
    const marker = bytes[i + 1];
    markers.push(marker);
    if (marker === 0xda) break;
    i += 2 + bytes[i + 2] * 256 + bytes[i + 3];
  }
  return markers;
}

interface Seen {
  status: number;
  headers: Headers;
  body: Uint8Array;
}

/** Sends one request through the Worker and checks everything that holds for any request. */
async function send(req: Request): Promise<Seen> {
  const url = new URL(req.url);
  const { env } = makeEnv();
  const { ctx, flush } = makeCtx();
  const upstream = serve(files);

  const res = await worker.fetch(req, env, ctx);
  const bytes = new Uint8Array(await res.arrayBuffer());
  await flush();
  const text = new TextDecoder().decode(bytes);
  const label = `${req.method} ${url.pathname}${url.search} → ${res.status} ${text.slice(0, 120)}`;

  // Storage is healthy and today is published: no client input may produce a
  // 5xx, least of all the 503 that stands for an uncaught exception.
  expect([200, 204, 304, 400, 403, 404, 405, 413], label).toContain(res.status);

  // Nothing the client sends changes where the Worker fetches from.
  for (const requested of upstream.requested) expect(requested, label).toMatch(UPSTREAM_URL);
  expect(upstream.requested.length, label).toBeLessThanOrEqual(2 * DATES.length + 2);

  // Errors and /api/health are exempt for HEAD: they hand the runtime the
  // same JSON body a GET gets, and the runtime drops the content of any HEAD
  // response.
  const bodilessHead = req.method === "HEAD" && res.status < 400 && url.pathname !== "/api/health";
  if (bodilessHead || res.status === 204 || res.status === 304) {
    expect(bytes.byteLength, label).toBe(0);
  }

  const telemetry = TELEMETRY_PATHS.has(url.pathname);
  const allowOrigin = res.headers.get("Access-Control-Allow-Origin");
  if (telemetry) {
    // Telemetry CORS is an allowlist: never a wildcard, never a reflection.
    expect([null, ALLOWED_ORIGIN], label).toContain(allowOrigin);
    // Which of those it is depends on Origin, so every answer says so.
    expect(res.headers.get("Vary"), label).toBe("Origin");
    if (res.status === 405) expect(res.headers.get("Allow"), label).toBe("POST, OPTIONS");
    return { status: res.status, headers: res.headers, body: bytes };
  }
  expect(allowOrigin, label).toBe("*");

  const contentType = res.headers.get("Content-Type");
  // The day viewer is a page for people: its 400 and 404 are HTML, so a
  // browser shows them with the date picker, rather than a JSON body.
  const page = url.pathname === "/" && (req.method === "GET" || req.method === "HEAD");
  if (res.status >= 400) {
    expect(contentType, label).toBe(page ? "text/html; charset=utf-8" : "application/json");
    expect(res.headers.get("Cache-Control"), label).toBe("no-store");
    if (req.method !== "HEAD" && !page) expect(JSON.parse(text), label).toEqual({ error: expect.any(String) });
  }
  if (page && req.method === "GET" && res.status !== 304) {
    // Nothing from the query reaches the page unescaped, and it never runs script.
    const elements = parsePage(text);
    expect(elements.filter((e) => e.name === "h1"), label).toHaveLength(1);
    expect(res.headers.get("Content-Security-Policy"), label).toMatch(/^default-src 'none'/);
  }
  if (req.method !== "GET" && req.method !== "HEAD") {
    expect(res.status, label).toBe(req.method === "OPTIONS" ? 204 : 405);
  }

  if (res.status === 200) {
    if (contentType === "application/json" && req.method === "GET") JSON.parse(text);
    if (contentType?.startsWith("image/")) {
      expect(["image/jpeg", "image/avif", "image/webp"], label).toContain(contentType);
      expect(res.headers.get("Vary"), label).toBe("Accept");
      const strip = url.searchParams.get("strip") === "true";
      const wantsJpeg = strip || url.searchParams.get("progressive") === "true";
      // ?strip=true and ?progressive=true are JPEG whatever the client accepts.
      if (wantsJpeg) expect(contentType, label).toBe("image/jpeg");
      expect(res.headers.get("X-Variant"), label).toMatch(
        strip ? /^stripped$/ : wantsJpeg ? /^(progressive|baseline)$/ : /^baseline$/,
      );
      // ?strip=true never returns EXIF, XMP or IPTC, pre-generated variant or not.
      if (strip && req.method === "GET") {
        expect(headerMarkers(bytes).filter((m) => m === 0xe1 || m === 0xed), label).toEqual([]);
        expect(headerMarkers(bytes).at(-1), label).toBe(0xda);
      }
    }
  }
  return { status: res.status, headers: res.headers, body: bytes };
}

const COMPARED_HEADERS = ["Content-Type", "Cache-Control", "ETag", "Vary", "X-Variant", "Last-Modified"];

function pick(headerValues: Headers): Record<string, string | null> {
  return Object.fromEntries(COMPARED_HEADERS.map((name) => [name, headerValues.get(name)]));
}

// ---------------------------------------------------------------------------
// Properties
// ---------------------------------------------------------------------------

describe("fuzz: worker.fetch", () => {
  beforeEach(() => {
    vi.stubGlobal("caches", { default: new FakeCache() });
  });

  it("any request gets a well-formed, non-5xx response and only ever reads release assets", { timeout: FUZZ_TIMEOUT }, async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("GET", "GET", "GET", "HEAD", "HEAD", "OPTIONS", "POST", "PUT", "DELETE", "PATCH"),
        path,
        query,
        headers,
        fc.option(body, { nil: undefined }),
        async (method, target, search, headerValues, payload) => {
          await send(request(method, `${target}${search}`, headerValues, payload));
        },
      ),
      runs(2),
    );
  });

  it("HEAD answers exactly as GET does, minus the body", { timeout: FUZZ_TIMEOUT }, async () => {
    await fc.assert(
      fc.asyncProperty(path, query, headers, async (target, search, headerValues) => {
        const get = await send(request("GET", `${target}${search}`, headerValues));
        const head = await send(request("HEAD", `${target}${search}`, headerValues));
        expect(head.status).toBe(get.status);
        expect(pick(head.headers)).toEqual(pick(get.headers));
      }),
    );
  });

  it("the ETag of a 200 revalidates to a 304 that describes the same response", { timeout: FUZZ_TIMEOUT }, async () => {
    await fc.assert(
      fc.asyncProperty(path, query, fc.option(accept, { nil: undefined }), async (target, search, acceptValue) => {
        const base: Headers_ = acceptValue === undefined ? {} : { Accept: acceptValue };
        const first = await send(request("GET", `${target}${search}`, base));
        const etag = first.headers.get("ETag");
        fc.pre(first.status === 200 && etag !== null);

        for (const validator of [etag!, `W/${etag}`, `"other", ${etag}`, "*"]) {
          const again = await send(request("GET", `${target}${search}`, { ...base, "If-None-Match": validator }));
          expect(again.status, validator).toBe(304);
          expect(again.headers.get("ETag"), validator).toBe(etag);
          expect(again.headers.get("Cache-Control"), validator).toBe(first.headers.get("Cache-Control"));
        }
        const miss = await send(request("GET", `${target}${search}`, { ...base, "If-None-Match": '"not-this-one"' }));
        expect(miss.status).toBe(200);
        expect(miss.body).toEqual(first.body);
      }),
    );
  });
});

/**
 * Page URLs as a browser or a forged report could send them: hosts and paths
 * long enough, or multi-byte enough, to pass Analytics Engine's limits once
 * parsed (a host is the 96-byte index; a path is percent-encoded, three bytes
 * per byte of UTF-8).
 */
const pageUrl = fc.oneof(
  fc
    .string({ unit: fc.constantFrom("a", "z", "0", "-", ".", "ü", "€", "😀", "Ａ"), minLength: 1, maxLength: 300 })
    .map((host) => `https://${host}x.example/`),
  fc
    .string({ unit: fc.constantFrom("a", " ", "<", "é", "€", "😀", "%", "/"), maxLength: 1300 })
    .map((path) => `https://kevintcoughlin.com/${path}`),
  fc.constantFrom(
    `https://${"a".repeat(97)}/`,
    `https://${"ü".repeat(40)}.example/`,
    `http://${"b".repeat(250)}.example:8080/${"€".repeat(1300)}`,
    `foo://${"é".repeat(200)}/x`,
  ),
);

describe("fuzz: telemetry ingestion", () => {
  it("writes one well-typed data point for a JSON object from an allowed origin, and nothing otherwise", { timeout: FUZZ_TIMEOUT }, async () => {
    const report = fc.oneof(
      {
        weight: 3,
        arbitrary: fc
          .dictionary(
            fc.oneof(
              fc.constantFrom("name", "value", "rating", "navigationType", "url", "message", "source", "lineno", "colno", "toString", "__proto__"),
              fc.string({ maxLength: 5 }),
            ),
            fc.oneof(
              fc.jsonValue({ maxDepth: 2 }),
              fc.constantFrom("https://kevintcoughlin.com/a?b#c", "http://[::1]:8/x", "//x", 1e308, -0),
              pageUrl,
            ),
            { maxKeys: 8 },
          )
          .map((value) => JSON.stringify(value)),
      },
      { weight: 2, arbitrary: jsonText },
      { weight: 1, arbitrary: fc.string({ maxLength: 80 }) },
      { weight: 1, arbitrary: fc.string({ minLength: 4000, maxLength: 4200 }) },
    );

    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("/api/vitals", "/api/err"),
        fc.constantFrom(ALLOWED_ORIGIN, ALLOWED_ORIGIN, ALLOWED_ORIGIN, "https://evil.example", `${ALLOWED_ORIGIN}.evil.example`, "null"),
        report,
        fc.option(headerText, { nil: undefined }),
        async (target, origin, payload, userAgent) => {
          const { env, vitals, errors } = makeEnv();
          const headerValues: Headers_ = { Origin: origin, "Content-Type": "application/json" };
          if (userAgent !== undefined) headerValues["User-Agent"] = userAgent;
          const res = await worker.fetch(request("POST", target, headerValues, payload), env);
          const writes = [...vitals.mock.calls, ...errors.mock.calls];

          if (origin !== ALLOWED_ORIGIN) {
            expect(res.status).toBe(403);
            expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
            expect(writes).toEqual([]);
            return;
          }
          expect(res.headers.get("Access-Control-Allow-Origin")).toBe(ALLOWED_ORIGIN);

          let parsed: unknown;
          try {
            parsed = JSON.parse(payload);
          } catch {
            parsed = undefined;
          }
          const isReport = typeof parsed === "object" && parsed !== null && !Array.isArray(parsed);
          // The limit is in bytes, not UTF-16 units.
          const expected = new TextEncoder().encode(payload).byteLength > 4096 ? 413 : isReport ? 204 : 400;
          expect(res.status).toBe(expected);
          if (expected !== 204) {
            expect(writes).toEqual([]);
            return;
          }

          // Exactly one point, in the dataset for this endpoint, holding only
          // what Analytics Engine accepts: strings, finite numbers, one index.
          expect((target === "/api/vitals" ? vitals : errors).mock.calls).toHaveLength(1);
          expect(writes).toHaveLength(1);
          const point = writes[0][0] as AnalyticsEngineDataPoint;
          expect(point.blobs!.every((b) => typeof b === "string")).toBe(true);
          expect(point.doubles!.every((d) => typeof d === "number" && Number.isFinite(d))).toBe(true);
          expect(point.indexes).toHaveLength(1);
          expect(typeof point.indexes![0]).toBe("string");
          expect(point.blobs!.at(-1)).toMatch(/^(mobile|desktop)$/);
        },
      ),
    );
  });

  it("any report that fits the body limit is stored, whatever its page URL and message", { timeout: FUZZ_TIMEOUT }, async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("/api/vitals", "/api/err"),
        pageUrl,
        fc.string({ unit: fc.constantFrom("x", "€", "😀", "\u0000"), maxLength: 1500 }),
        async (target, url, message) => {
          const report = target === "/api/vitals"
            ? { name: "LCP", value: 1, rating: message, navigationType: "navigate", url }
            : { message, source: url, lineno: 1, colno: 2 };
          const payload = JSON.stringify(report);
          fc.pre(new TextEncoder().encode(payload).byteLength <= 4096);
          const { env, vitals, errors } = makeEnv();
          const res = await worker.fetch(
            request("POST", target, { Origin: ALLOWED_ORIGIN, "Content-Type": "application/json" }, payload),
            env,
          );
          expect(res.status, payload.slice(0, 200)).toBe(204);
          // checkDataPoint threw for anything Analytics Engine would refuse.
          expect([...vitals.mock.results, ...errors.mock.results].map((r) => r.type)).toEqual(["return"]);
        },
      ),
    );
  });

  it("the origin allowlist never contains an empty or padded entry", async () => {
    await fc.assert(
      fc.property(fc.array(fc.oneof(fc.constantFrom("", " ", ",", "https://a.example"), fc.string({ maxLength: 12 })), { maxLength: 5 }), (parts) => {
        const origins = getAllowedOrigins({ ALLOWED_ORIGINS: parts.join(",") } as Parameters<typeof getAllowedOrigins>[0]);
        // A request with no Origin header is looked up as "", so an empty
        // entry would let every non-browser client through.
        for (const origin of origins) {
          expect(origin).not.toBe("");
          expect(origin).toBe(origin.trim());
          expect(origin).not.toContain(",");
        }
      }),
    );
  });
});

describe("fuzz: request parsing helpers", () => {
  it("negotiateFormat only picks a format the client named, and ?format= always wins", { timeout: FUZZ_TIMEOUT }, async () => {
    await fc.assert(
      fc.property(accept, fc.option(queryValue, { nil: undefined }), (acceptValue, format) => {
        const url = new URL("https://bauhaus.example/api/today");
        if (format !== undefined) url.searchParams.set("format", format);
        const picked = negotiateFormat(new Request(url, { headers: { Accept: acceptValue } }), url);

        expect(["avif", "webp", "jpeg"]).toContain(picked);
        const explicit = format?.toLowerCase();
        if (explicit === "avif" || explicit === "webp" || explicit === "jpeg") {
          expect(picked).toBe(explicit);
          expect(hasInvalidFormat(url)).toBe(false);
          return;
        }
        expect(hasInvalidFormat(url)).toBe(format !== undefined && explicit !== "auto");
        // JPEG is the fallback every client can decode. Anything else must
        // have been asked for by name, with a non-zero q.
        if (picked !== "jpeg") {
          const mentions = acceptValue
            .split(",")
            .map((part) => part.split(";").map((p) => p.trim().toLowerCase()))
            .filter(([type]) => type === `image/${picked}`);
          expect(mentions.length).toBeGreaterThan(0);
          expect(mentions[0].slice(1)).not.toContain("q=0");
        }
      }),
    );
  });

  it("parseArchiveQuery accepts only a limit of 1-1000 and a before that is a real YYYY-MM-DD day", async () => {
    await fc.assert(
      fc.property(fc.option(queryValue, { nil: undefined }), fc.option(queryValue, { nil: undefined }), (limit, before) => {
        const url = new URL("https://bauhaus.example/api/archive");
        if (limit !== undefined) url.searchParams.set("limit", limit);
        if (before !== undefined) url.searchParams.set("before", before);
        const parsed = parseArchiveQuery(url);

        const limitOk = limit === undefined || (/^[0-9]+$/.test(limit) && BigInt(limit) >= 1n && BigInt(limit) <= 1000n);
        // Checked independently of the Worker's isCalendarDate: the day must
        // survive a round trip through Date.UTC unchanged.
        const beforeOk =
          before === undefined ||
          (/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(before) &&
            (() => {
              const [y, m, d] = before.split("-").map(Number);
              const day = new Date(0);
              day.setUTCFullYear(y, m - 1, d);
              return day.getUTCFullYear() === y && day.getUTCMonth() === m - 1 && day.getUTCDate() === d;
            })());
        if (!limitOk || !beforeOk) {
          expect(parsed).toEqual({ error: expect.any(String) });
          return;
        }
        expect(parsed).toEqual({ limit: limit === undefined ? 100 : Number(limit), before: before ?? null });
      }),
    );
  });

  it("following next links walks the whole archive once, newest first", async () => {
    const day = fc.integer({ min: 0, max: 20000 }).map((n) => new Date(n * 86_400_000).toISOString().slice(0, 10));
    await fc.assert(
      fc.property(
        fc.uniqueArray(day, { maxLength: 60 }),
        fc.integer({ min: 1, max: 70 }),
        fc.option(day, { nil: null }),
        fc.boolean(),
        (dates, limit, before, complete) => {
          const listing = { dates: [...dates].sort(), complete };
          const walked: string[] = [];
          let query = { limit, before };
          for (let page = 0; ; page++) {
            expect(page).toBeLessThanOrEqual(dates.length);
            const body = buildArchivePage(listing, query);
            expect(body.count).toBe(body.dates.length);
            expect(body.count).toBeLessThanOrEqual(limit);
            expect(body.total).toBe(dates.length);
            expect(body.truncated).toBe(complete ? undefined : true);
            walked.push(...body.dates);
            if (body.next === undefined) break;
            expect(body.count).toBe(limit);
            // The link is one the route itself accepts.
            const next = parseArchiveQuery(new URL(body.next, "https://bauhaus.example"));
            if ("error" in next) throw new Error(`next link ${body.next} is rejected: ${next.error}`);
            query = next;
          }
          const expected = listing.dates.filter((d) => before === null || d < before).reverse();
          expect(walked).toEqual(expected);
        },
      ),
    );
  });

  it("parseHttpDate reads back exactly what toUTCString writes, and nothing Date.parse merely tolerates", async () => {
    const instant = fc.integer({ min: Date.UTC(1970, 0, 1), max: Date.UTC(9999, 11, 31, 23, 59, 59) });
    await fc.assert(
      fc.property(instant, (ms) => {
        const seconds = Math.floor(ms / 1000) * 1000;
        expect(parseHttpDate(new Date(ms).toUTCString())).toBe(seconds);
      }),
    );
    await fc.assert(
      fc.property(fc.oneof(headerText, fc.date({ noInvalidDate: true }).map((d) => d.toISOString())), (value) => {
        const parsed = parseHttpDate(value);
        if (parsed === null) return;
        // Only the three HTTP-date shapes, naming a real instant.
        expect(value).toMatch(/^[A-Z][a-z]{2,8},? (\d{2}[ -][A-Z][a-z]{2}[ -]\d{2,4} |[A-Z][a-z]{2} [ \d]\d )\d{2}:\d{2}:\d{2}( GMT| \d{4})$/);
        expect(Number.isFinite(parsed)).toBe(true);
      }),
    );
  });

  it("strippedVariantEtag is a strong validator distinct from, and unique to, its baseline", async () => {
    const etag = fc.oneof(
      fc.string({ unit: fc.constantFrom(..."0123456789abcdef"), minLength: 1, maxLength: 64 }).map((hex) => `"${hex}"`),
      fc.string({ unit: fc.constantFrom(..."0123456789abcdef"), minLength: 1, maxLength: 64 }).map((hex) => `W/"${hex}"`),
    );
    await fc.assert(
      fc.property(etag, etag, (a, b) => {
        const stripped = strippedVariantEtag(a);
        expect(stripped).toMatch(/^"strip-[0-9a-f]+"$/);
        expect(stripped).not.toBe(a);
        const same = a.replace(/^W\//, "") === b.replace(/^W\//, "");
        expect(strippedVariantEtag(b) === stripped).toBe(same);
      }),
    );
    expect(strippedVariantEtag(undefined)).toBe('"strip-none"');
  });
});

// Keeps the constant honest: the fixture's cache policy is the pipeline's.
it("fixture objects use the publisher's immutable cache policy", () => {
  expect(IMMUTABLE).toContain("immutable");
});
