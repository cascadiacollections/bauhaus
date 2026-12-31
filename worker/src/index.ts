/**
 * Bauhaus API — Cloudflare Worker serving stylized CC0 artwork.
 *
 * Storage is GitHub Releases on ASSETS_REPO, read through an R2Bucket-shaped
 * adapter (src/storage.ts), so the routes below still speak the R2 API.
 *
 * Routes:
 *   GET|HEAD /api/today               → today's stylized image
 *   GET|HEAD /api/today.json          → today's metadata
 *   GET|HEAD /api/today.manifest.json → today's responsive manifest
 *   GET|HEAD /api/:date               → stylized image for YYYY-MM-DD
 *   GET|HEAD /api/:date/original      → original unstylized image
 *   GET|HEAD /api/:date.json          → metadata for date
 *   GET|HEAD /api/:date.manifest.json → responsive manifest for date
 *   GET|HEAD /api/archive             → dates that have published artwork
 *   GET|HEAD /api/feed.atom           → Atom feed of the newest artwork
 *   GET|HEAD /                        → the day viewer (newest day, or ?date=YYYY-MM-DD)
 *   POST     /api/vitals              → ingest Web Vitals RUM (Analytics Engine)
 *   POST     /api/err                 → ingest JS error RUM (Analytics Engine)
 *
 * Cron (scheduled): commits recent metadata and manifests to the
 * HISTORY_REPO Artifacts repo — see src/history.ts.
 *
 * Format negotiation:
 *   ?format=auto|jpeg|avif|webp overrides Accept-header negotiation.
 *   Worker inspects Accept header to pick the best pre-generated variant
 *   (AVIF > WebP > JPEG) and falls back to JPEG when a variant is missing.
 *
 * Query parameters:
 *   ?progressive=true    → progressive JPEG, or baseline JPEG if that variant
 *                          is missing. Never another format: a client that
 *                          asked for JPEG must not receive AVIF.
 *   ?strip=true          → EXIF-stripped JPEG. The pre-generated variant is
 *                          preferred; otherwise the baseline JPEG is served
 *                          with APP1 (EXIF/XMP) and APP13 (IPTC) removed.
 *                          Never another format, and never the untouched
 *                          baseline — that file can still carry GPS.
 */

import {
  buildAtomFeed,
  canonicalOrigin,
  entryTimestamp,
  feedEtag,
  feedUpdated,
  FEED_ENTRY_LIMIT,
  type FeedEntryInput,
  type FeedMetadata,
} from "./feed";
import { recordHistory, type HistoryEnv } from "./history";
import { stripJpegMetadata } from "./jpeg";
import {
  archivePosition,
  dayHref,
  pageCsp,
  pageEtag,
  renderDayPage,
  renderMissingPage,
  renderUnavailablePage,
} from "./page";
import { isCalendarDate, objectBytes, storageFor, type StorageEnv } from "./storage";

interface Env extends StorageEnv {
  WEB_VITALS: AnalyticsEngineDataset;
  WEB_ERRORS: AnalyticsEngineDataset;
  ALLOWED_ORIGINS: string;
}

/** Supported image formats in negotiation priority order: AVIF > WebP > JPEG. */
type ImageFormat = "avif" | "webp" | "jpeg";

const FORMAT_EXT: Record<ImageFormat, string> = {
  avif: ".avif",
  webp: ".webp",
  jpeg: ".jpg",
};

const FORMAT_CONTENT_TYPE: Record<ImageFormat, string> = {
  avif: "image/avif",
  webp: "image/webp",
  jpeg: "image/jpeg",
};

/** Values `?format=` accepts. Anything else is a client error, not a fallback. */
const FORMAT_PARAMS = new Set(["avif", "webp", "jpeg", "auto"]);

/**
 * True when `?format=` is present but not a value we support.
 *
 * Silently negotiating past a bad value made `?format=png` and `?format=jpg`
 * indistinguishable from `?format=auto`, so a typo in a caller's code looked
 * like it worked and quietly served something else.
 */
export function hasInvalidFormat(url: URL): boolean {
  const param = url.searchParams.get("format");
  if (param === null) return false;
  return !FORMAT_PARAMS.has(param.toLowerCase());
}

const NEGOTIATED_FORMATS: readonly ImageFormat[] = ["avif", "webp", "jpeg"];

/**
 * q-value of an explicitly named type, or null when the header never names it.
 *
 * A wildcard (`*` / `*`) or `image/` + `*` is not a match. Clients that send
 * only those — curl, and the wallpaper one-liners — get JPEG, which is what
 * they can decode.
 * The first mention wins, so a later duplicate cannot raise a `q=0`.
 */
function splitOutsideQuotes(value: string, separator: string, allowEscape = true): string[] {
  const parts: string[] = [];
  let start = 0;
  let quoted = false;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (allowEscape && quoted && ch === "\\") {
      i += 1;
    } else if (ch === '"') {
      quoted = !quoted;
    } else if (!quoted && ch === separator) {
      parts.push(value.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(value.slice(start));
  return parts;
}

function explicitAcceptQuality(accept: string, mime: string): number | null {
  let found: number | null = null;
  for (const part of splitOutsideQuotes(accept, ",")) {
    const [typeRaw, ...params] = splitOutsideQuotes(part, ";");
    if (typeRaw.trim().toLowerCase() !== mime) continue;
    let q = 1;
    for (const param of params) {
      const match = /^\s*q\s*=\s*([0-9]+(?:\.[0-9]*)?|\.[0-9]+)\s*$/i.exec(param);
      if (!match) continue;
      const parsed = Number(match[1]);
      if (Number.isFinite(parsed)) {
        q = Math.min(1, Math.max(0, parsed));
        // RFC 9110 §12.4.2: parameters after the weight are accept-ext, not weights.
        break;
      }
    }
    if (found === null) found = q;
  }
  return found;
}

export function negotiateFormat(request: Request, url: URL): ImageFormat {
  const param = url.searchParams.get("format")?.toLowerCase();
  if (param === "avif" || param === "webp" || param === "jpeg") return param;

  // ?format=auto or absent → negotiate via Accept. A q of 0 means "not
  // acceptable"; includes("image/avif") used to treat `image/avif;q=0` as a
  // request for AVIF, and it ignored a client that preferred JPEG.
  const accept = request.headers.get("Accept") ?? "";
  let best: ImageFormat | null = null;
  let bestQ = 0;
  for (const format of NEGOTIATED_FORMATS) {
    const q = explicitAcceptQuality(accept, FORMAT_CONTENT_TYPE[format]);
    // Equal q keeps the earlier format: AVIF, then WebP, then JPEG.
    if (q === null || q <= bestQ) continue;
    best = format;
    bestQ = q;
  }
  return best ?? "jpeg";
}

function datePath(dateStr: string): string {
  // YYYY-MM-DD → YYYY/MM/DD
  const [y, m, d] = dateStr.split("-");
  return `${y}/${m}/${d}`;
}

async function getToday(bucket: R2Bucket): Promise<string> {
  const obj = await bucket.get("latest.json");
  if (!obj) throw new NoLatestError("No latest.json found");
  const data: { date: string } = await obj.json();
  return data.date;
}

export function isProgressive(url: URL): boolean {
  return url.searchParams.get("progressive") === "true";
}

export function isStrip(url: URL): boolean {
  return url.searchParams.get("strip") === "true";
}

/** Methods the read routes answer, for CORS and for a 405's Allow header. */
const READ_METHODS = "GET, HEAD, OPTIONS";

function corsHeaders(): HeadersInit {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": READ_METHODS,
    // ETag and X-Variant are not CORS-safelisted, so without this a script on
    // another origin could not read the validator it needs to revalidate.
    "Access-Control-Expose-Headers": "ETag, X-Variant",
  };
}

/**
 * Preflight answer for the read routes. If-None-Match and If-Modified-Since
 * are not CORS-safelisted request headers, so a cross-origin script that
 * revalidated was refused at the preflight.
 */
function preflightHeaders(): HeadersInit {
  return {
    ...corsHeaders(),
    "Access-Control-Allow-Headers": "If-None-Match, If-Modified-Since",
    "Access-Control-Max-Age": "86400",
  };
}

/**
 * True for a date that could have been published: a real calendar day, no
 * later than tomorrow in UTC (today's publish, with a day of clock slack).
 *
 * Every other date is a 404 without asking GitHub. `/api/2026-02-30` and
 * `/api/9999-12-31` each cost an upstream request before, and there are
 * millions of such paths, enough to spend the Worker's GitHub allowance.
 */
export function isPublishableDate(date: string, nowMs: number): boolean {
  if (!isCalendarDate(date)) return false;
  const tomorrow = new Date(nowMs + 86_400_000).toISOString().slice(0, 10);
  return date <= tomorrow;
}

// ---------------------------------------------------------------------------
// Telemetry helpers
// ---------------------------------------------------------------------------

const TELEMETRY_BODY_LIMIT = 4096;
const TELEMETRY_ORIGINS_DEFAULT =
  "https://kevintcoughlin.com,https://www.kevintcoughlin.com";

export function getAllowedOrigins(env: Env): Set<string> {
  const raw = (env.ALLOWED_ORIGINS ?? TELEMETRY_ORIGINS_DEFAULT).trim();
  const value = raw || TELEMETRY_ORIGINS_DEFAULT;
  return new Set(value.split(",").map((s) => s.trim()).filter(Boolean));
}

function telemetryCorsHeaders(origin: string): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "POST",
    "Access-Control-Allow-Headers": "content-type",
    ...TELEMETRY_VARY,
  };
}

/**
 * Every telemetry response depends on the Origin header: allowed origins get
 * their own Access-Control-Allow-Origin, any other gets a 403. Without Vary a
 * cache in between could hand one origin's answer to another.
 */
const TELEMETRY_VARY = { "Vary": "Origin" } as const;

// Analytics Engine's per-data-point limits. workerd's writeDataPoint() throws a
// TypeError past any of them, which escaped as a 503: an `url` or `source` of
// https://<97 characters of host>/ was enough. Real values are far shorter, so
// the fields are cut to fit rather than the report refused.
/** Bytes in the single index (the page's host). */
const AE_INDEX_BYTES = 96;
/** Bytes kept of a short field: a host (DNS names stop at 253), a metric name or rating. */
const SHORT_BLOB_BYTES = 256;
/** Bytes kept of a long field: a message, a URL or a path. */
const LONG_BLOB_BYTES = 4096;

const utf8 = new TextEncoder();

/**
 * `value` cut to at most `maxBytes` of UTF-8, on a code point boundary.
 * Exported for tests.
 */
export function truncateUtf8(value: string, maxBytes: number): string {
  if (utf8.encode(value).byteLength <= maxBytes) return value;
  let out = "";
  let used = 0;
  for (const ch of value) {
    const size = utf8.encode(ch).byteLength;
    if (used + size > maxBytes) break;
    out += ch;
    used += size;
  }
  return out;
}

export function classifyUA(ua: string): "mobile" | "desktop" {
  return /Mobile|Android|iPhone|iPad/i.test(ua) ? "mobile" : "desktop";
}

async function handleTelemetry(
  request: Request,
  env: Env,
  path: string,
): Promise<Response> {
  const origin = request.headers.get("Origin") ?? "";
  const allowedOrigins = getAllowedOrigins(env);

  // Handle OPTIONS preflight
  if (request.method === "OPTIONS") {
    if (!allowedOrigins.has(origin)) {
      return new Response(null, { status: 403, headers: TELEMETRY_VARY });
    }
    return new Response(null, {
      status: 204,
      headers: telemetryCorsHeaders(origin),
    });
  }

  // Only POST accepted. RFC 9110 §15.5.6: a 405 says which methods are.
  if (request.method !== "POST") {
    return new Response("Method Not Allowed", {
      status: 405,
      headers: { "Allow": "POST, OPTIONS", ...TELEMETRY_VARY },
    });
  }

  // Validate origin
  if (!allowedOrigins.has(origin)) {
    return new Response("Forbidden", { status: 403, headers: TELEMETRY_VARY });
  }

  // Reject oversized requests early via Content-Length
  const contentLength = parseInt(request.headers.get("content-length") ?? "0", 10);
  if (contentLength > TELEMETRY_BODY_LIMIT) {
    return new Response("Payload Too Large", {
      status: 413,
      headers: telemetryCorsHeaders(origin),
    });
  }

  // Read and size-check the body. Content-Length is optional (a chunked
  // body has none), so the read itself stops at the limit: request.text()
  // took the whole body into memory first, and counted UTF-16 units, not bytes.
  const body = await readCapped(request, TELEMETRY_BODY_LIMIT);
  if (body === null) {
    return new Response("Payload Too Large", {
      status: 413,
      headers: telemetryCorsHeaders(origin),
    });
  }

  let data: Record<string, unknown>;
  try {
    data = JSON.parse(body);
  } catch {
    data = null as unknown as Record<string, unknown>;
  }
  // Valid JSON that isn't an object (null, [], "s") used to throw on the first
  // field read, or String() on {"toString":1}, and come back as a 503.
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return new Response("Bad Request", {
      status: 400,
      headers: telemetryCorsHeaders(origin),
    });
  }

  const ua = request.headers.get("User-Agent") ?? "";
  const uaClass = classifyUA(ua);

  if (path === "/api/vitals") {
    let host = "";
    let urlPath = "";
    try {
      const pageUrl = new URL(text(data.url));
      host = pageUrl.hostname;
      urlPath = pageUrl.pathname;
    } catch {
      // malformed URL — store empty strings
    }

    env.WEB_VITALS.writeDataPoint({
      blobs: [
        short(text(data.name)),
        short(text(data.rating)),
        short(text(data.navigationType)),
        short(host),
        long(urlPath),
        uaClass,
      ],
      doubles: [num(data.value)],
      indexes: [truncateUtf8(host, AE_INDEX_BYTES)],
    });
  } else {
    // /api/err
    let host = "";
    let urlPath = "";
    try {
      const sourceUrl = new URL(text(data.source));
      host = sourceUrl.hostname;
      urlPath = sourceUrl.pathname;
    } catch {
      // malformed URL — store empty strings
    }

    env.WEB_ERRORS.writeDataPoint({
      blobs: [
        long(text(data.message)),
        long(text(data.source)),
        short(host),
        long(urlPath),
        uaClass,
      ],
      doubles: [num(data.lineno), num(data.colno)],
      indexes: [truncateUtf8(host, AE_INDEX_BYTES)],
    });
  }

  return new Response(null, {
    status: 204,
    headers: telemetryCorsHeaders(origin),
  });
}

/** The body as UTF-8 text, or null once it passes `limit` bytes (the rest is never read). */
async function readCapped(request: Request, limit: number): Promise<string | null> {
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

/**
 * ETag for a JPEG whose metadata was removed on the way out.
 *
 * Derived from the baseline validator so HEAD and GET agree without either
 * one hashing the body. It must not be the baseline ETag: the bytes differ
 * whenever APP1/APP13 was present, and a shared cache keys on this URL plus
 * the validator.
 */
export function strippedVariantEtag(httpEtag: string | undefined): string {
  const inner = (httpEtag ?? "")
    .trim()
    .replace(/^W\//, "")
    .replaceAll('"', "")
    .trim();
  return `"strip-${inner || "none"}"`;
}

function bytesStream(bytes: Uint8Array): ReadableStream {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

/**
 * Baseline JPEG with EXIF/XMP/IPTC removed, for `?strip=true` when the
 * pipeline did not publish `*.stripped.jpg`.
 *
 * Originals never get a pre-generated stripped asset (only the stylized
 * image does), so without this `/api/:date/original?strip=true` fell through
 * to the baseline file — the one that still carries the camera's GPS.
 */
async function stripBaseline(
  bucket: R2Bucket,
  basePath: string,
): Promise<{ obj: R2ObjectBody; contentType: string } | null> {
  const base = await bucket.get(`${basePath}.jpg`);
  if (!base) return null;
  const clean = stripJpegMetadata(await objectBytes(base));
  const key = `${basePath}.stripped.jpg`;
  const obj = {
    key,
    httpEtag: strippedVariantEtag(base.httpEtag),
    httpMetadata: {
      contentType: "image/jpeg",
      cacheControl: base.httpMetadata?.cacheControl,
    },
    body: bytesStream(clean),
  } as R2ObjectBody;
  return { obj, contentType: "image/jpeg" };
}

/**
 * Which encoding of an image a request asks for: the negotiated format, or
 * one of the JPEG variants named in the query (`?progressive=true`,
 * `?strip=true`). They travel together through every image lookup.
 */
interface ImageVariant {
  format: ImageFormat;
  progressive: boolean;
  strip: boolean;
}

async function getImageObject(
  bucket: R2Bucket,
  basePath: string,
  { format, progressive, strip }: ImageVariant,
): Promise<{ obj: R2ObjectBody; contentType: string } | null> {
  // Privacy wins over progressive: both flags means "no EXIF", and the
  // progressive asset is the one that still has it.
  if (strip) {
    const stripped = await bucket.get(`${basePath}.stripped.jpg`);
    if (stripped) return { obj: stripped, contentType: "image/jpeg" };
    return stripBaseline(bucket, basePath);
  }

  // An explicit JPEG variant must not fall through to Accept negotiation.
  // `?progressive=true` used to serve AVIF whenever the progressive asset
  // was missing and the client accepted AVIF.
  if (progressive) {
    const obj = await bucket.get(`${basePath}.progressive.jpg`);
    if (obj) return { obj, contentType: "image/jpeg" };
    const baseline = await bucket.get(`${basePath}.jpg`);
    if (baseline) return { obj: baseline, contentType: "image/jpeg" };
    return null;
  }

  // Try the negotiated format
  const key = `${basePath}${FORMAT_EXT[format]}`;
  const obj = await bucket.get(key);
  if (obj) return { obj, contentType: FORMAT_CONTENT_TYPE[format] };

  // Fall back to JPEG if the requested format is unavailable
  if (format !== "jpeg") {
    const fallback = await bucket.get(`${basePath}.jpg`);
    if (fallback) return { obj: fallback, contentType: "image/jpeg" };
  }

  return null;
}

/**
 * Resolves which R2 key and content-type would be served for a given image
 * request, using metadata-only head() calls (Class A ops) instead of get().
 * Used for If-None-Match checks to avoid reading the full object body.
 */
async function headImageObject(
  bucket: R2Bucket,
  basePath: string,
  { format, progressive, strip }: ImageVariant,
): Promise<{ head: R2Object; key: string; contentType: string } | null> {
  // Same order as getImageObject. The strip fallback's ETag is derived from
  // the baseline head, so a conditional request does not download the image.
  if (strip) {
    const key = `${basePath}.stripped.jpg`;
    const h = await bucket.head(key);
    if (h) return { head: h, key, contentType: "image/jpeg" };
    const baselineKey = `${basePath}.jpg`;
    const baseline = await bucket.head(baselineKey);
    if (!baseline) return null;
    return {
      head: {
        key,
        httpEtag: strippedVariantEtag(baseline.httpEtag),
        httpMetadata: baseline.httpMetadata,
      } as R2Object,
      key,
      contentType: "image/jpeg",
    };
  }

  if (progressive) {
    const key = `${basePath}.progressive.jpg`;
    const h = await bucket.head(key);
    if (h) return { head: h, key, contentType: "image/jpeg" };
    const baselineKey = `${basePath}.jpg`;
    const baseline = await bucket.head(baselineKey);
    if (baseline) return { head: baseline, key: baselineKey, contentType: "image/jpeg" };
    return null;
  }

  const key = `${basePath}${FORMAT_EXT[format]}`;
  const h = await bucket.head(key);
  if (h) return { head: h, key, contentType: FORMAT_CONTENT_TYPE[format] };

  if (format !== "jpeg") {
    const fallbackKey = `${basePath}.jpg`;
    const fh = await bucket.head(fallbackKey);
    if (fh) return { head: fh, key: fallbackKey, contentType: "image/jpeg" };
  }

  return null;
}

/** Returns true when the If-None-Match header value matches the given ETag. */
function normalizeEtag(etag: string): string {
  const value = etag.trim();
  // RFC 9110 §8.8.3: no whitespace between the weak indicator and opaque-tag.
  return value.startsWith('W/"') ? value.slice(2) : value;
}

function etagMatches(ifNoneMatch: string, httpEtag: string | undefined): boolean {
  if (ifNoneMatch.trim() === "*") return true;
  if (!httpEtag) return false;
  const target = normalizeEtag(httpEtag);
  if (!target) return false;
  // RFC 9110 §8.8.3: backslashes are literal inside entity-tags, not escapes.
  return splitOutsideQuotes(ifNoneMatch, ",", false)
    .some((e) => normalizeEtag(e) === target);
}

/**
 * Cache-control for date-specific resources — immutable because the pipeline
 * publishes a date once and refuses to rewrite it (see _assert_unpublished in
 * src/upload.py). Kept byte-identical to IMMUTABLE_CACHE in src/upload.py: R2
 * stores that value on the object and it is preferred over this constant, so
 * this is only the fallback for objects written by something other than the
 * pipeline.
 */
const IMMUTABLE_CACHE = "public, max-age=31536000, s-maxage=31536000, immutable";

/**
 * Cache-control for /api/today* — this resolves to a new date every morning.
 *
 * s-maxage must stay below the publish interval. At the old 86400 an edge PoP
 * that filled its cache shortly before the 04:00 UTC run kept serving the
 * previous day's artwork for a further 24 hours, so viewers behind that PoP
 * never saw a day's art at all. One hour bounds the staleness while still
 * absorbing the overwhelming majority of traffic.
 */
const TODAY_CACHE = "public, max-age=300, s-maxage=3600, stale-while-revalidate=604800";

// ---------------------------------------------------------------------------
// Archive index
// ---------------------------------------------------------------------------

/** Dates returned by /api/archive when the caller does not ask for a size. */
const ARCHIVE_DEFAULT_LIMIT = 100;

/** Ceiling on ?limit=. A year of art is 365 dates, so this is several pages. */
const ARCHIVE_MAX_LIMIT = 1000;

/**
 * Cap on list() round trips per archive request.
 *
 * A paginating bucket is drained so the newest dates can be served first:
 * list order is ascending, and the newest page is the one every caller wants.
 * At one publish per day and 1000 keys per call, this bounds the walk at
 * roughly 68 years of art while stopping a pathologically large bucket
 * (a stray prefix, a bulk import) from pinning the Worker. The production
 * bucket does not paginate. It returns the latest day's dates.json as one
 * page, so a normal request makes a single call.
 */
const ARCHIVE_MAX_LIST_CALLS = 25;

/**
 * Extracts the publish date from a metadata object key, or null if the key is
 * not one.
 *
 * Deliberately strict about the `.json` suffix: the same prefix also holds
 * `<date>.json.sig` when signing is enabled, and counting both would report
 * every signed day twice.
 */
export function dateFromMetadataKey(key: string): string | null {
  const match = key.match(/^metadata\/(\d{4})\/(\d{2})\/(\d{2})\.json$/);
  if (!match) return null;
  const date = `${match[1]}-${match[2]}-${match[3]}`;
  return isCalendarDate(date) ? date : null;
}

export interface ArchiveQuery {
  limit: number;
  before: string | null;
}

/**
 * Parses ?limit= and ?before=, or returns an error message for the caller.
 *
 * Invalid values are rejected rather than clamped, for the same reason
 * `?format=` is: a silently corrected `?limit=abc` looks like it worked and
 * quietly returns a different page than the caller asked for.
 */
export function parseArchiveQuery(url: URL): ArchiveQuery | { error: string } {
  const rawLimit = url.searchParams.get("limit");
  let limit = ARCHIVE_DEFAULT_LIMIT;
  if (rawLimit !== null) {
    if (!/^\d+$/.test(rawLimit)) {
      return { error: "limit must be a positive integer" };
    }
    limit = parseInt(rawLimit, 10);
    if (limit < 1 || limit > ARCHIVE_MAX_LIMIT) {
      return { error: `limit must be between 1 and ${ARCHIVE_MAX_LIMIT}` };
    }
  }

  // A real day only: "2026-13-45" compared as a string and quietly returned
  // a page for a date that does not exist.
  const before = url.searchParams.get("before");
  if (before !== null && !isCalendarDate(before)) {
    return { error: "before must be a date in YYYY-MM-DD form" };
  }

  return { limit, before };
}

/**
 * Every published date, oldest first.
 *
 * Keys are `metadata/YYYY/MM/DD.json`, so lexicographic order is chronological
 * and no sorting is needed. Production reads this from the latest day's
 * dates.json (one cached object, signature keys left out). A bucket that
 * paginates is walked until it ends or ARCHIVE_MAX_LIST_CALLS is hit.
 */
async function listPublishedDates(
  bucket: R2Bucket,
): Promise<{ dates: string[]; complete: boolean }> {
  const dates: string[] = [];
  let cursor: string | undefined;
  let complete = false;

  for (let call = 0; call < ARCHIVE_MAX_LIST_CALLS; call++) {
    const page = await bucket.list({ prefix: "metadata/", cursor });
    for (const object of page.objects) {
      const date = dateFromMetadataKey(object.key);
      if (date) dates.push(date);
    }
    if (!page.truncated) {
      complete = true;
      break;
    }
    cursor = page.cursor;
  }

  return { dates, complete };
}

/**
 * False when the archive index is complete and does not list `date`.
 *
 * A truncated listing (ARCHIVE_MAX_LIST_CALLS) cannot rule a day out, so the
 * lookup goes ahead as it did before the index was consulted.
 */
async function isArchived(bucket: R2Bucket, date: string): Promise<boolean> {
  const { dates, complete } = await listPublishedDates(bucket);
  return !complete || dates.includes(date);
}

/**
 * Builds one page of the archive index from the full date list.
 *
 * Paging is by date rather than an opaque cursor: dates are immutable and
 * meaningful, so `?before=` survives new publishes, can be constructed by hand,
 * and means the same thing tomorrow as it does today.
 */
export interface ArchivePage {
  dates: string[];
  count: number;
  total: number;
  /**
   * The first published day, whatever page this is, so a date picker can be
   * bounded without walking every page (bauhaus-android#207 hard-codes it).
   * The walk runs oldest first, so it is right even when `truncated`.
   */
  oldest?: string;
  next?: string;
  truncated?: true;
}

export function buildArchivePage(
  listing: { dates: string[]; complete: boolean },
  query: ArchiveQuery,
): ArchivePage {
  const newestFirst = [...listing.dates].reverse();
  const eligible = query.before === null
    ? newestFirst
    : newestFirst.filter((date) => date < query.before!);
  const page = eligible.slice(0, query.limit);

  const body: ArchivePage = {
    dates: page,
    count: page.length,
    total: listing.dates.length,
  };
  if (listing.dates.length > 0) body.oldest = listing.dates[0];
  if (eligible.length > page.length) {
    body.next = `/api/archive?limit=${query.limit}&before=${page[page.length - 1]}`;
  }
  // The walk stopped at ARCHIVE_MAX_LIST_CALLS, so `total` counts what was
  // seen rather than what exists. Say so instead of reporting a short count as
  // if it were the whole archive.
  if (!listing.complete) body.truncated = true;
  return body;
}

/**
 * GET|HEAD /api/archive — which dates have published artwork.
 *
 * Without this, the archive is undiscoverable: every other date endpoint
 * requires the caller to already know the date, so a gallery or a "random past
 * day" consumer has nothing to enumerate and has to guess.
 */
async function serveArchive(
  bucket: R2Bucket,
  url: URL,
  isHead: boolean,
): Promise<Response> {
  const query = parseArchiveQuery(url);
  if ("error" in query) return errorResponse(400, query.error);

  const body = buildArchivePage(await listPublishedDates(bucket), query);
  const headers = {
    "Content-Type": "application/json",
    // The newest page gains an entry every morning, so this tracks /api/today
    // rather than the immutable per-date resources it indexes.
    "Cache-Control": TODAY_CACHE,
    ...corsHeaders(),
  };

  return new Response(isHead ? null : JSON.stringify(body), { status: 200, headers });
}

// ---------------------------------------------------------------------------
// Atom feed
// ---------------------------------------------------------------------------

/**
 * Cache-Control for /api/feed.atom. An hour is what the RSS best-practices
 * guide recommends for a daily feed: readers that honour it poll 24 times a
 * day, and the conditional request each one makes is answered from the R2
 * listing alone (see feedEtag).
 */
const FEED_CACHE = "public, max-age=3600";

/**
 * UTC hour from which /api/health stops accepting yesterday's artwork.
 *
 * generate.yml publishes at 04:00 UTC and retries at 10:00. A run is capped at
 * 20 minutes, and GitHub can start a scheduled run well after its slot, so the
 * retry gets until 12:00 before a missing publish counts as a failure. Move
 * this with the cron times.
 */
const HEALTH_GRACE_HOUR_UTC = 12;

function feedHeaders(etag: string, lastModifiedMs?: number): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/atom+xml; charset=utf-8",
    "Cache-Control": FEED_CACHE,
    "ETag": etag,
    ...corsHeaders(),
  };
  if (lastModifiedMs !== undefined) {
    headers["Last-Modified"] = new Date(lastModifiedMs).toUTCString();
  }
  return headers;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTH = MONTHS.join("|");
const TIME = "(\\d{2}):(\\d{2}):(\\d{2})";
const IMF_FIXDATE = new RegExp(`^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\\d{2}) (${MONTH}) (\\d{4}) ${TIME} GMT$`);
const RFC850_DATE = new RegExp(
  `^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\\d{2})-(${MONTH})-(\\d{2}) ${TIME} GMT$`,
);
const ASCTIME_DATE = new RegExp(`^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (${MONTH}) ( \\d|\\d{2}) ${TIME} (\\d{4})$`);

/**
 * An HTTP-date (RFC 9110 §5.6.7) in epoch ms, or null for anything else.
 *
 * Date.parse accepts far more: "0" is 2000-01-01, "2030" is 2030-01-01, and a
 * client that sent one of those got 304s for years. RFC 9110 §13.1.3 says an
 * If-Modified-Since that is not an HTTP-date is ignored. All three formats are
 * accepted, as recipients must; a two-digit RFC 850 year more than 50 years
 * ahead is read as the past century.
 */
export function parseHttpDate(value: string, nowMs: number = Date.now()): number | null {
  let day: string, month: string, year: number, hh: string, mm: string, ss: string;
  let m = IMF_FIXDATE.exec(value);
  if (m) {
    [, day, month, , hh, mm, ss] = m;
    year = Number(m[3]);
  } else if ((m = RFC850_DATE.exec(value))) {
    [, day, month, , hh, mm, ss] = m;
    const cutoff = new Date(nowMs);
    const cutoffMonth = cutoff.getUTCMonth();
    cutoff.setUTCFullYear(cutoff.getUTCFullYear() + 50);
    // Avoid rolling Feb 29 forward into Mar 1 in non-leap years.
    if (cutoff.getUTCMonth() !== cutoffMonth) cutoff.setUTCDate(0);
    year = Math.floor(cutoff.getUTCFullYear() / 100) * 100 + Number(m[3]);
    const candidateMonth = MONTHS.indexOf(month);
    const candidateDay = Number(day);
    const candidate = Date.UTC(year, candidateMonth, candidateDay, Number(hh), Number(mm), Number(ss));
    const rolled = new Date(candidate);
    if (
      candidate > cutoff.getTime() ||
      rolled.getUTCFullYear() !== year ||
      rolled.getUTCMonth() !== candidateMonth ||
      rolled.getUTCDate() !== candidateDay
    ) {
      year -= 100;
    }
  } else if ((m = ASCTIME_DATE.exec(value))) {
    [, month, day, hh, mm, ss] = m;
    year = Number(m[6]);
  } else {
    return null;
  }
  const monthIndex = MONTHS.indexOf(month);
  const d = Number(day.trim());
  const ms = Date.UTC(year, monthIndex, d, Number(hh), Number(mm), Number(ss));
  const back = new Date(ms);
  // Date.UTC rolls 31 Feb over into March and 24:00 into the next day.
  if (
    back.getUTCFullYear() !== year || back.getUTCMonth() !== monthIndex || back.getUTCDate() !== d ||
    back.getUTCHours() !== Number(hh) || back.getUTCMinutes() !== Number(mm) || back.getUTCSeconds() !== Number(ss)
  ) {
    return null;
  }
  return ms;
}

/** True when If-Modified-Since is an HTTP-date at or after the last modification (second precision). */
function notModifiedSince(ifModifiedSince: string, lastModifiedMs: number): boolean {
  const since = parseHttpDate(ifModifiedSince);
  return since !== null && Math.floor(lastModifiedMs / 1000) * 1000 <= since;
}

async function loadFeedEntry(bucket: R2Bucket, date: string): Promise<FeedEntryInput | null> {
  const obj = await bucket.get(`metadata/${datePath(date)}.json`);
  if (!obj) return null;
  // Only bytes that arrived and do not parse (SyntaxError) fall back. A
  // failed read still throws, as a 503: the feed's ETag covers only the
  // dates, so a reader would keep a detail-less entry from a passing fault.
  const meta = await obj.json<unknown>().catch((err: unknown) => {
    if (err instanceof SyntaxError) return null;
    throw err;
  });
  if (typeof meta === "object" && meta !== null && !Array.isArray(meta)) {
    return { date, meta: meta as FeedMetadata };
  }
  console.error(`metadata for ${date} is not a JSON object`);
  return { date, meta: {} };
}

/**
 * Reads the metadata for each date in parallel, skipping any that have gone
 * missing. Metadata that is not a JSON object renders as an entry with no
 * details: the day's art exists, and the file is immutable, so failing the
 * request would take the whole feed down until the day aged out of it.
 */
async function loadFeedEntries(bucket: R2Bucket, dates: string[]): Promise<FeedEntryInput[]> {
  const loaded = await Promise.all(dates.map((date) => loadFeedEntry(bucket, date)));
  return loaded.filter((e): e is FeedEntryInput => e !== null);
}

/**
 * Computes `Last-Modified` (`feedUpdated`) by walking newest-first without
 * reading every entry. Once the first readable entry establishes `latest`,
 * only an earlier date whose 2-day `generated_at` window could still exceed
 * `latest` (at most the previous calendar day) is read.
 */
async function loadFeedLastModified(
  bucket: R2Bucket,
  dates: string[],
  now: number,
): Promise<number | null> {
  let latest: number | null = null;
  for (const date of dates) {
    if (latest !== null) {
      if (latest >= now || Date.parse(`${date}T00:00:00Z`) + 2 * 86_400_000 <= latest) {
        break;
      }
    }
    const entry = await loadFeedEntry(bucket, date);
    if (!entry) continue;
    const ts = entryTimestamp(entry, now);
    latest = latest === null ? ts : Math.max(latest, ts);
  }
  return latest;
}

/**
 * GET|HEAD /api/feed.atom — the newest FEED_ENTRY_LIMIT days as Atom 1.0.
 *
 * Conditional requests are the common case, so they stay on the date index.
 * If-None-Match compares the ETag from that index and reads no metadata.
 * If-Modified-Since and HEAD read only the newest day's metadata (plus the
 * previous day when its 2-day `generated_at` window could exceed it). Only a
 * full 200 reads every entry. The index is the latest day's dates.json, stored
 * in the colo cache with the other release assets, so a repeat poll does not
 * download it again.
 */
async function serveFeed(request: Request, bucket: R2Bucket, url: URL, isHead: boolean): Promise<Response> {
  const listing = await listPublishedDates(bucket);
  const dates = listing.dates.slice(-FEED_ENTRY_LIMIT).reverse();
  if (dates.length === 0) throw new NoLatestError("No published dates");

  const origin = canonicalOrigin(url);
  const etag = await feedEtag(dates, origin);
  const now = Date.now();

  // RFC 9110 §13.1.3: If-Modified-Since is ignored when If-None-Match is present.
  let lastModified: number | null | undefined;
  const ifNoneMatch = request.headers.get("If-None-Match");
  if (ifNoneMatch !== null) {
    if (etagMatches(ifNoneMatch, etag)) {
      return new Response(null, { status: 304, headers: feedHeaders(etag) });
    }
  } else {
    const ifModifiedSince = request.headers.get("If-Modified-Since");
    if (ifModifiedSince !== null) {
      lastModified = await loadFeedLastModified(bucket, dates, now);
      if (lastModified !== null && notModifiedSince(ifModifiedSince, lastModified)) {
        return new Response(null, { status: 304, headers: feedHeaders(etag, lastModified) });
      }
    }
  }

  // HEAD needs only Last-Modified, matching GET without reading every entry.
  if (isHead) {
    const updated = lastModified !== undefined ? lastModified : await loadFeedLastModified(bucket, dates, now);
    if (updated === null) throw new NoLatestError("No metadata for published dates");
    return new Response(null, { status: 200, headers: feedHeaders(etag, updated) });
  }

  const entries = await loadFeedEntries(bucket, dates);
  if (entries.length === 0) throw new NoLatestError("No metadata for published dates");
  const headers = feedHeaders(etag, feedUpdated(entries, now));
  return new Response(buildAtomFeed(entries, origin, now), { status: 200, headers });
}

// ---------------------------------------------------------------------------
// Day viewer (src/page.ts)
// ---------------------------------------------------------------------------

/**
 * Cache-Control for a day page: stored, but revalidated on every use.
 *
 * It was TODAY_CACHE, whose week of stale-while-revalidate let a browser show
 * `/` from days ago (the art, and a picker that stopped short of today) when a
 * tab came back from sleep or the page was reopened, and refresh it only for
 * the next visit. The images stay immutable; a page revalidation is a 304
 * computed from the cached date index alone, so checking every time is cheap.
 */
const PAGE_CACHE = "public, no-cache";

/**
 * GET|HEAD / — one day as a page: the newest by default, or `?date=`.
 *
 * A date must be in the archive before its metadata is read, so a bad or
 * unpublished date costs only the cached date index, never a GitHub request.
 * The page links to the days either side and its picker is bounded to the
 * archive, so it is not immutable: it is PAGE_CACHE, with an ETag from the
 * date index alone (see pageEtag) so a revalidation reads no metadata.
 */
async function servePage(request: Request, bucket: R2Bucket, url: URL, isHead: boolean): Promise<Response> {
  const { dates } = await listPublishedDates(bucket);
  const requested = url.searchParams.get("date");

  const csp = await pageCsp();
  const html = (status: number, body: string, extra: Record<string, string> = {}): Response =>
    new Response(isHead ? null : body, {
      status,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": csp,
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-store",
        ...corsHeaders(),
        ...extra,
      },
    });

  if (requested && !isCalendarDate(requested)) {
    const bounds = dates.length > 0 ? { oldest: dates[0], newest: dates[dates.length - 1] } : null;
    return html(400, renderMissingPage(null, bounds, "invalid"));
  }
  if (dates.length === 0) return html(404, renderMissingPage(null, null, "empty"));
  // An empty ?date= (a form submitted without a value) means the newest day.
  const date = requested || dates[dates.length - 1];
  const position = archivePosition(dates, date)!;
  if (!dates.includes(date)) return html(404, renderMissingPage(date, position, "missing"));

  const origin = canonicalOrigin(url);
  const etag = await pageEtag(date, position, origin);
  const cached = { "Cache-Control": PAGE_CACHE, ETag: etag };
  const ifNoneMatch = request.headers.get("If-None-Match");
  if (isHead || ifNoneMatch !== null) {
    const head = await bucket.head(`metadata/${datePath(date)}.json`);
    if (!head) return html(404, renderMissingPage(date, position, "missing"));
    if (ifNoneMatch !== null && etagMatches(ifNoneMatch, etag)) {
      return new Response(null, { status: 304, headers: { ...cached, ...corsHeaders() } });
    }
    if (isHead) return html(200, "", cached);
  }

  // Same tolerance as the feed: unparseable bytes render as a day with no
  // details, a failed read is a 503.
  const meta = await loadFeedEntries(bucket, [date]);
  if (meta.length === 0) return html(404, renderMissingPage(date, position, "missing"));
  return html(200, renderDayPage(date, meta[0].meta, position, origin), cached);
}

/**
 * The day viewer's answer to a storage fault: an HTML page, like its 400 and
 * 404, not the API's JSON. Never stored, so a reload once GitHub answers
 * again shows the day; Retry-After says when that is worth trying.
 */
async function pageUnavailable(err: unknown, url: URL, isHead: boolean): Promise<Response> {
  console.error("Unhandled error", err);
  const date = url.searchParams.get("date");
  const retry = date && isCalendarDate(date) ? dayHref(date) : "/";
  return new Response(isHead ? null : renderUnavailablePage(retry), {
    status: 503,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": await pageCsp(),
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store",
      "Retry-After": "60",
      ...corsHeaders(),
    },
  });
}

/** Builds the shared response headers for image endpoints. */
function buildImageHeaders(
  key: string,
  httpEtag: string | undefined,
  httpMetadata: R2HTTPMetadata | undefined,
  contentType: string,
  today: boolean,
): Record<string, string> {
  const variant = key?.endsWith(".progressive.jpg")
    ? "progressive"
    : key?.endsWith(".stripped.jpg")
      ? "stripped"
      : "baseline";
  const headers: Record<string, string> = {
    "Content-Type": contentType,
    "Cache-Control": objectCacheControl(httpMetadata, today),
    "Vary": "Accept",
    "X-Variant": variant,
    "Accept-CH": "DPR, Width, Viewport-Width",
    ...corsHeaders(),
  };
  if (httpEtag) headers["ETag"] = httpEtag;
  return headers;
}

function imageResponse(obj: R2ObjectBody, contentType: string, today = false): Response {
  const headers = buildImageHeaders(obj.key ?? "", obj.httpEtag, obj.httpMetadata, contentType, today);
  return new Response(obj.body, { headers });
}

function jsonResponse(obj: R2ObjectBody, today = false): Response {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "Cache-Control": objectCacheControl(obj.httpMetadata, today),
    ...corsHeaders(),
  };
  if (obj.httpEtag) headers["ETag"] = obj.httpEtag;
  return new Response(obj.body, { headers });
}

function notModified(etag: string | undefined, cacheControl: string, negotiated: boolean): Response {
  // A 304 that omits Cache-Control and Vary invites caches to fall back to
  // their own heuristics for how long the stored copy stays fresh, and to
  // ignore that images are content-negotiated on Accept. Both must match what
  // the corresponding 200 said: a cache copies a 304's headers onto its
  // stored response, so a Vary the 200 lacked split the JSON routes' cache
  // entries by Accept.
  const headers: Record<string, string> = {
    "Cache-Control": cacheControl,
    ...corsHeaders(),
  };
  if (etag) headers["ETag"] = etag;
  if (negotiated) headers["Vary"] = "Accept";
  return new Response(null, { status: 304, headers });
}

/** Cache-Control of a 200 for a stored object: TODAY_CACHE on /api/today*, else what the object carries. */
function objectCacheControl(httpMetadata: R2HTTPMetadata | undefined, today: boolean): string {
  return today ? TODAY_CACHE : (httpMetadata?.cacheControl ?? IMMUTABLE_CACHE);
}

/** JSON error with CORS — the single shape every non-telemetry failure uses. */
function errorResponse(status: number, msg: string, cacheControl = "no-store"): Response {
  return new Response(JSON.stringify({ error: msg }), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": cacheControl,
      ...corsHeaders(),
    },
  });
}

function notFound(msg: string): Response {
  return errorResponse(404, msg);
}

/**
 * Serves an image response, using R2 head() for If-None-Match checks to avoid
 * reading the full object body when a 304 Not Modified response is appropriate.
 * When isHead is true, returns the same headers as GET but without a body.
 */
async function serveImage(
  request: Request,
  bucket: R2Bucket,
  basePath: string,
  variant: ImageVariant,
  today: boolean,
  notFoundMsg: string,
  isHead = false,
): Promise<Response> {
  const ifNoneMatch = request.headers.get("If-None-Match");

  if (isHead || ifNoneMatch) {
    const headResult = await headImageObject(bucket, basePath, variant);
    if (!headResult) return notFound(notFoundMsg);
    if (ifNoneMatch && etagMatches(ifNoneMatch, headResult.head.httpEtag)) {
      return notModified(headResult.head.httpEtag, objectCacheControl(headResult.head.httpMetadata, today), true);
    }
    if (isHead) {
      const headers = buildImageHeaders(
        headResult.key,
        headResult.head.httpEtag,
        headResult.head.httpMetadata,
        headResult.contentType,
        today,
      );
      return new Response(null, { status: 200, headers });
    }
    // ETag miss: resolve the body the same way a plain GET would. Going back
    // through getImageObject matters for ?strip=true, which may rewrite the
    // baseline JPEG; bucket.get(key) would serve the EXIF that rewrite removes.
  }

  const result = await getImageObject(bucket, basePath, variant);
  if (!result) return notFound(notFoundMsg);
  return imageResponse(result.obj, result.contentType, today);
}

/**
 * Serves a JSON response, using R2 head() for If-None-Match checks to avoid
 * reading the full object body when a 304 Not Modified response is appropriate.
 * When isHead is true, returns the same headers as GET but without a body.
 */
async function serveJson(
  request: Request,
  bucket: R2Bucket,
  key: string,
  today: boolean,
  notFoundMsg: string,
  isHead = false,
): Promise<Response> {
  const ifNoneMatch = request.headers.get("If-None-Match");

  if (isHead || ifNoneMatch) {
    const head = await bucket.head(key);
    if (!head) return notFound(notFoundMsg);
    if (ifNoneMatch && etagMatches(ifNoneMatch, head.httpEtag)) {
      return notModified(head.httpEtag, objectCacheControl(head.httpMetadata, today), false);
    }
    if (isHead) {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        "Cache-Control": objectCacheControl(head.httpMetadata, today),
        ...corsHeaders(),
      };
      if (head.httpEtag) headers["ETag"] = head.httpEtag;
      return new Response(null, { status: 200, headers });
    }
    const obj = await bucket.get(key);
    if (!obj) return notFound(notFoundMsg);
    return jsonResponse(obj, today);
  }

  const obj = await bucket.get(key);
  if (!obj) return notFound(notFoundMsg);
  return jsonResponse(obj, today);
}

/**
 * Serves a non-JSON, non-image object (currently the detached PGP signature)
 * with the same conditional-request handling as the other endpoints.
 */
async function serveBinary(
  request: Request,
  bucket: R2Bucket,
  key: string,
  contentType: string,
  notFoundMsg: string,
  isHead = false,
): Promise<Response> {
  const ifNoneMatch = request.headers.get("If-None-Match");

  const headers = (etag: string | undefined): Record<string, string> => {
    const h: Record<string, string> = {
      "Content-Type": contentType,
      "Cache-Control": IMMUTABLE_CACHE,
      ...corsHeaders(),
    };
    if (etag) h["ETag"] = etag;
    return h;
  };

  if (isHead || ifNoneMatch) {
    const head = await bucket.head(key);
    if (!head) return notFound(notFoundMsg);
    if (ifNoneMatch && etagMatches(ifNoneMatch, head.httpEtag)) {
      return notModified(head.httpEtag, IMMUTABLE_CACHE, false);
    }
    if (isHead) return new Response(null, { status: 200, headers: headers(head.httpEtag) });
  }

  const obj = await bucket.get(key);
  if (!obj) return notFound(notFoundMsg);
  return new Response(obj.body, { headers: headers(obj.httpEtag) });
}

/** 503 for upstream failures — same JSON+CORS shape as notFound(). */
function unavailable(msg: string): Response {
  return errorResponse(503, msg);
}

/** Raised when latest.json is missing, to separate "not published yet" from a genuine R2 fault. */
class NoLatestError extends Error {}

export default {
  async fetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    // Without this, a storage fault or a missing latest.json escapes as a bare 500
    // carrying no CORS headers, so browsers see an opaque CORS failure rather
    // than the JSON error every other path returns — precisely when the API is
    // already unhealthy.
    try {
      return await handle(request, env, ctx);
    } catch (err) {
      if (err instanceof NoLatestError) {
        return notFound("No artwork published yet");
      }
      console.error("Unhandled error", err);
      return unavailable("Upstream storage unavailable");
    }
  },

  async scheduled(controller: ScheduledController, env: Env & HistoryEnv, ctx: ExecutionContext): Promise<void> {
    // A rejection here marks the invocation failed in the dashboard and
    // `wrangler tail`; the next run retries the same window.
    ctx.waitUntil(
      recordHistory(env, new Date(controller.scheduledTime), storageFor(env, ctx)).then((r) => {
        console.log(
          r.commit
            ? `history: committed ${r.commit} (${r.dates.join(", ")})`
            : "history: nothing new to record",
        );
      }),
    );
  },
};

/**
 * GET /api/health → publish freshness, for an external uptime monitor.
 *
 * The failure mode with no signal at all is the cron simply not running:
 * GitHub disables scheduled workflows after 60 days of repo inactivity,
 * and a skipped or failed schedule produces no run, so the ntfy hooks in
 * generate.yml never fire. Staleness measured at the serving end catches
 * that, plus R2 write failures and publish bugs, in one probe.
 *
 * "ok" means today's artwork is published, or it is still before
 * HEALTH_GRACE_HOUR_UTC and yesterday's is the newest there can be.
 */
async function serveHealth(env: Env, ctx?: ExecutionContext, isHead = false): Promise<Response> {
  let today: string;
  try {
    today = await getToday(storageFor(env, ctx));
  } catch (err) {
    // Never published, misconfigured, or upstream down — either way this probe
    // must report unhealthy rather than the generic error handler's response.
    const reason = err instanceof NoLatestError ? "no artwork published" : "storage unavailable";
    return new Response(isHead ? null : JSON.stringify({ status: "unhealthy", error: reason }), {
      status: 503,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...corsHeaders() },
    });
  }
  const publishedMs = typeof today === "string" && isCalendarDate(today)
    ? Date.parse(`${today}T00:00:00Z`)
    : NaN;
  const staleDays = Number.isNaN(publishedMs)
    ? null
    : Math.floor((Date.now() - publishedMs) / 86_400_000);
  // Yesterday's artwork is current only until today's had its chance:
  // the 04:00 UTC run and its 10:00 retry. Past the grace hour it means
  // today's publish did not happen, and the probe must say so the same
  // day, not at the following midnight.
  const healthy =
    staleDays !== null &&
    (staleDays <= 0 ||
      (staleDays === 1 && new Date().getUTCHours() < HEALTH_GRACE_HOUR_UTC));
  return new Response(
    isHead ? null : JSON.stringify({ status: healthy ? "ok" : "stale", date: today, stale_days: staleDays }),
    {
      status: healthy ? 200 : 503,
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
        ...corsHeaders(),
      },
    },
  );
}

async function handle(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    // Telemetry endpoints — handled separately (POST only, origin-gated CORS)
    if (path === "/api/vitals" || path === "/api/err") {
      return handleTelemetry(request, env, path);
    }

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: preflightHeaders() });
    }

    const isHead = request.method === "HEAD";

    if (request.method !== "GET" && !isHead) {
      // RFC 9110 §15.5.6: a 405 must say which methods are allowed.
      const res = errorResponse(405, "Method not allowed");
      res.headers.set("Allow", READ_METHODS);
      return res;
    }

    if (path === "/api/health") {
      return serveHealth(env, ctx, isHead);
    }

    // GET|HEAD / → the day viewer
    if (path === "/") {
      try {
        return await servePage(request, storageFor(env, ctx), url, isHead);
      } catch (err) {
        return pageUnavailable(err, url, isHead);
      }
    }

    // Construction throws on a bad ASSETS_REPO; that lands in fetch()'s catch
    // as a 503, like any other storage fault.
    const bucket = storageFor(env, ctx);

    // GET|HEAD /api/archive → the dates that have published artwork
    if (path === "/api/archive") {
      return serveArchive(bucket, url, isHead);
    }

    // GET|HEAD /api/feed.atom → Atom feed of the newest artwork
    if (path === "/api/feed.atom") {
      return serveFeed(request, bucket, url, isHead);
    }

    if (hasInvalidFormat(url)) {
      return errorResponse(400, "Unsupported format. Use avif, webp, jpeg, or auto");
    }

    const variant: ImageVariant = {
      format: negotiateFormat(request, url),
      progressive: isProgressive(url),
      strip: isStrip(url),
    };

    // GET|HEAD /api/today → stylized image
    if (path === "/api/today") {
      const today = await getToday(bucket);
      return serveImage(request, bucket, `stylized/${datePath(today)}`, variant, true, "No image for today", isHead);
    }

    // GET|HEAD /api/today.json → metadata
    if (path === "/api/today.json") {
      const today = await getToday(bucket);
      return serveJson(request, bucket, `metadata/${datePath(today)}.json`, true, "No metadata for today", isHead);
    }

    // GET|HEAD /api/today.manifest.json → responsive manifest
    if (path === "/api/today.manifest.json") {
      const today = await getToday(bucket);
      return serveJson(request, bucket, `manifests/${datePath(today)}.json`, true, "No manifest for today", isHead);
    }

    // A date that cannot have been published is a 404 before any lookup.
    const routeDate = path.match(/^\/api\/(\d{4}-\d{2}-\d{2})(?:$|[./])/)?.[1];
    if (routeDate !== undefined && !isPublishableDate(routeDate, Date.now())) {
      return notFound(`No artwork for ${routeDate}`);
    }
    // So is a real day that is not in the archive. Every day since year 0000
    // passes the check above, and each one cost a request for its release's
    // objects.json, cached for only MISSING_TTL: enough distinct paths to
    // spend the Worker's GitHub allowance. The index is the cached dates.json
    // every other route reads, and it is what /api/archive lists, so the
    // archive and the date routes now agree on which days exist.
    if (routeDate !== undefined && !(await isArchived(bucket, routeDate))) {
      return notFound(`No artwork for ${routeDate}`);
    }

    // GET|HEAD /api/:date.manifest.json → responsive manifest for date
    const manifestMatch = path.match(/^\/api\/(\d{4}-\d{2}-\d{2})\.manifest\.json$/);
    if (manifestMatch) {
      return serveJson(request, bucket, `manifests/${datePath(manifestMatch[1])}.json`, false, `No manifest for ${manifestMatch[1]}`, isHead);
    }

    // GET|HEAD /api/:date.json.sig → detached PGP signature over the metadata
    //
    // The pipeline has always been able to upload this object, but nothing
    // served it, so a published signature could never actually be fetched and
    // checked — signing was unverifiable by construction.
    const sigMatch = path.match(/^\/api\/(\d{4}-\d{2}-\d{2})\.json\.sig$/);
    if (sigMatch) {
      return serveBinary(
        request,
        bucket,
        `metadata/${datePath(sigMatch[1])}.json.sig`,
        "application/pgp-signature",
        `No signature for ${sigMatch[1]}`,
        isHead,
      );
    }

    // GET|HEAD /api/:date.json → metadata for date
    const jsonMatch = path.match(/^\/api\/(\d{4}-\d{2}-\d{2})\.json$/);
    if (jsonMatch) {
      return serveJson(request, bucket, `metadata/${datePath(jsonMatch[1])}.json`, false, `No metadata for ${jsonMatch[1]}`, isHead);
    }

    // GET|HEAD /api/:date/original → original image
    const origMatch = path.match(/^\/api\/(\d{4}-\d{2}-\d{2})\/original$/);
    if (origMatch) {
      return serveImage(request, bucket, `originals/${datePath(origMatch[1])}`, variant, false, `No original for ${origMatch[1]}`, isHead);
    }

    // GET|HEAD /api/:date → stylized image for date
    const dateMatch = path.match(/^\/api\/(\d{4}-\d{2}-\d{2})$/);
    if (dateMatch) {
      return serveImage(request, bucket, `stylized/${datePath(dateMatch[1])}`, variant, false, `No image for ${dateMatch[1]}`, isHead);
    }

    return notFound("Not found. Try /api/today, /api/YYYY-MM-DD, /api/archive, or /api/feed.atom");
}

/** A telemetry field as a string; anything but a string or number is dropped. */
function text(value: unknown): string {
  return typeof value === "string" || typeof value === "number" ? String(value) : "";
}

function short(value: string): string {
  return truncateUtf8(value, SHORT_BLOB_BYTES);
}

function long(value: string): string {
  return truncateUtf8(value, LONG_BLOB_BYTES);
}

/** A telemetry field as a number; anything but a finite number is 0. */
function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}
