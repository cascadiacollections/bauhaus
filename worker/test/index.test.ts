import { describe, it, expect, vi, beforeEach } from "vitest";
import worker, { negotiateFormat } from "../src/index";
import { listDaysOf } from "./archive-list";

// ---------------------------------------------------------------------------
// Helpers to build mock R2 objects
// ---------------------------------------------------------------------------

function fakeR2Body(
  data: string | object,
  contentType?: string,
  etag?: string,
  key?: string,
): R2ObjectBody {
  const body =
    typeof data === "string" ? data : JSON.stringify(data);
  return {
    key,
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(body));
        controller.close();
      },
    }),
    httpMetadata: contentType ? { contentType } : undefined,
    json: () => Promise.resolve(typeof data === "object" ? data : JSON.parse(data)),
    httpEtag: etag,
  } as unknown as R2ObjectBody;
}

function fakeR2Head(key: string, etag: string): R2Object {
  return {
    key,
    httpEtag: etag,
    etag: etag.replace(/"/g, ""),
    httpMetadata: {},
  } as unknown as R2Object;
}

// Values may be undefined: the it.each tables below omit keys per case, and
// the implementation already normalises a miss to null.
function makeBucket(objects: Record<string, R2ObjectBody | undefined>): R2Bucket {
  return {
    get: vi.fn(async (key: string) => objects[key] ?? null),
    list: listDaysOf(() => Object.keys(objects).filter((key) => objects[key] !== undefined)),
    head: vi.fn(async (key: string) => {
      const obj = objects[key];
      if (!obj) return null;
      const etag = (obj as unknown as { httpEtag?: string }).httpEtag ?? `"etag-${key}"`;
      return fakeR2Head(key, etag);
    }),
  } as unknown as R2Bucket;
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

/** Minimal JPEG: JFIF + EXIF (with a GPS string) + IPTC + a scan. */
function jpegWithPrivacySegments(): Uint8Array {
  const segment = (marker: number, payload: Uint8Array) => {
    const len = payload.byteLength + 2;
    const out = new Uint8Array(4 + payload.byteLength);
    out[0] = 0xff;
    out[1] = marker;
    out[2] = len >> 8;
    out[3] = len & 0xff;
    out.set(payload, 4);
    return out;
  };
  const text = (s: string) => new TextEncoder().encode(s);
  return concatBytes([
    new Uint8Array([0xff, 0xd8]),
    segment(0xe0, text("JFIF\0")),
    segment(0xe1, text("Exif\0\0GPS:37.7749,-122.4194")),
    segment(0xed, text("IPTC-SECRET")),
    new Uint8Array([0xff, 0xda, 0x00, 0x02]),
    text("SCAN"),
    new Uint8Array([0xff, 0xd9]),
  ]);
}

function bytesObject(bytes: Uint8Array, etag: string, key: string): R2ObjectBody {
  return {
    key,
    httpEtag: etag,
    httpMetadata: { contentType: "image/jpeg" },
    arrayBuffer: async () => bytes.slice().buffer,
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    }),
  } as unknown as R2ObjectBody;
}

function makeRequest(
  path: string,
  opts?: { accept?: string; method?: string },
): Request {
  return new Request(`https://example.com${path}`, {
    method: opts?.method ?? "GET",
    headers: opts?.accept ? { Accept: opts.accept } : {},
  });
}

// ---------------------------------------------------------------------------
// Helpers for telemetry tests
// ---------------------------------------------------------------------------

function makeAnalyticsDataset(): AnalyticsEngineDataset {
  return { writeDataPoint: vi.fn() } as unknown as AnalyticsEngineDataset;
}

const ALLOWED_ORIGIN = "https://kevintcoughlin.com";

function makeTelemetryEnv(): {
  BUCKET: R2Bucket;
  WEB_VITALS: AnalyticsEngineDataset;
  WEB_ERRORS: AnalyticsEngineDataset;
  ALLOWED_ORIGINS: string;
} {
  return {
    BUCKET: makeBucket({}),
    WEB_VITALS: makeAnalyticsDataset(),
    WEB_ERRORS: makeAnalyticsDataset(),
    ALLOWED_ORIGINS: ALLOWED_ORIGIN,
  };
}

// ---------------------------------------------------------------------------
// negotiateFormat — pure function tests
// ---------------------------------------------------------------------------

describe("negotiateFormat", () => {
  it("returns avif when ?format=avif", () => {
    const req = makeRequest("/api/2025-01-01?format=avif");
    const url = new URL(req.url);
    expect(negotiateFormat(req, url)).toBe("avif");
  });

  it("returns webp when ?format=webp", () => {
    const req = makeRequest("/api/2025-01-01?format=webp");
    const url = new URL(req.url);
    expect(negotiateFormat(req, url)).toBe("webp");
  });

  it("returns jpeg when ?format=jpeg", () => {
    const req = makeRequest("/api/2025-01-01?format=jpeg");
    const url = new URL(req.url);
    expect(negotiateFormat(req, url)).toBe("jpeg");
  });

  it("is case-insensitive for ?format param", () => {
    const req = makeRequest("/api/2025-01-01?format=AVIF");
    const url = new URL(req.url);
    expect(negotiateFormat(req, url)).toBe("avif");
  });

  it("returns avif when Accept includes image/avif", () => {
    const req = makeRequest("/api/2025-01-01", {
      accept: "image/avif,image/webp,image/jpeg,*/*",
    });
    const url = new URL(req.url);
    expect(negotiateFormat(req, url)).toBe("avif");
  });

  it("returns webp when Accept includes image/webp but not avif", () => {
    const req = makeRequest("/api/2025-01-01", {
      accept: "image/webp,image/jpeg,*/*",
    });
    const url = new URL(req.url);
    expect(negotiateFormat(req, url)).toBe("webp");
  });

  it("returns jpeg when Accept has no avif or webp", () => {
    const req = makeRequest("/api/2025-01-01", {
      accept: "image/jpeg,*/*",
    });
    const url = new URL(req.url);
    expect(negotiateFormat(req, url)).toBe("jpeg");
  });

  it("returns jpeg when Accept header is absent", () => {
    const req = makeRequest("/api/2025-01-01");
    const url = new URL(req.url);
    expect(negotiateFormat(req, url)).toBe("jpeg");
  });

  it("?format= overrides Accept header", () => {
    const req = makeRequest("/api/2025-01-01?format=jpeg", {
      accept: "image/avif,image/webp,*/*",
    });
    const url = new URL(req.url);
    expect(negotiateFormat(req, url)).toBe("jpeg");
  });

  it("?format=auto falls through to Accept negotiation", () => {
    const req = makeRequest("/api/2025-01-01?format=auto", {
      accept: "image/webp,*/*",
    });
    const url = new URL(req.url);
    expect(negotiateFormat(req, url)).toBe("webp");
  });

  it("does not select a format the client rejected with q=0", () => {
    const req = makeRequest("/api/2025-01-01", {
      accept: "image/avif;q=0, image/webp, image/jpeg",
    });
    expect(negotiateFormat(req, new URL(req.url))).toBe("webp");
  });

  it("does not select a format rejected with an RFC 9110 trailing-dot q=0.", () => {
    const req = makeRequest("/api/2025-01-01", {
      accept: "image/avif;q=0., image/webp;q=0.5",
    });
    expect(negotiateFormat(req, new URL(req.url))).toBe("webp");

    const onlyRejected = makeRequest("/api/2025-01-01", {
      accept: "image/avif;q=0.",
    });
    expect(negotiateFormat(onlyRejected, new URL(onlyRejected.url))).toBe("jpeg");

    const trailingDotOne = makeRequest("/api/2025-01-01", {
      accept: "image/avif;q=0.5, image/webp;q=1.",
    });
    expect(negotiateFormat(trailingDotOne, new URL(trailingDotOne.url))).toBe("webp");
  });

  it("ignores commas and semicolons inside quoted Accept parameters", () => {
    const quotedComma = makeRequest("/api/2025-01-01", {
      accept: 'text/html;ext="a,image/avif;q=1", image/jpeg;q=0.5',
    });
    expect(negotiateFormat(quotedComma, new URL(quotedComma.url))).toBe("jpeg");

    const quotedSemicolon = makeRequest("/api/2025-01-01", {
      accept: 'image/avif;q=0;ext="a;q=1;b", image/webp;q=0.5',
    });
    expect(negotiateFormat(quotedSemicolon, new URL(quotedSemicolon.url))).toBe("webp");

    const escapedQuote = makeRequest("/api/2025-01-01", {
      accept: 'image/avif;q=0;ext="a\\";q=1;b", image/webp;q=0.5',
    });
    expect(negotiateFormat(escapedQuote, new URL(escapedQuote.url))).toBe("webp");
  });

  it("uses the first q parameter and ignores later q accept-ext parameters", () => {
    const excludedThenExt = makeRequest("/api/2025-01-01", {
      accept: "image/avif;q=0;q=1, image/webp;q=0.5",
    });
    expect(negotiateFormat(excludedThenExt, new URL(excludedThenExt.url))).toBe("webp");

    const lowerThenHigherExt = makeRequest("/api/2025-01-01", {
      accept: "image/avif;q=0.2;q=1, image/webp;q=0.5",
    });
    expect(negotiateFormat(lowerThenHigherExt, new URL(lowerThenHigherExt.url))).toBe("webp");
  });

  it("prefers the format with the higher q, not the one named first in our list", () => {
    const req = makeRequest("/api/2025-01-01", {
      accept: "image/avif;q=0.5, image/jpeg;q=1",
    });
    expect(negotiateFormat(req, new URL(req.url))).toBe("jpeg");
  });

  it("keeps JPEG for */* so curl and the wallpaper one-liners still get a JPEG", () => {
    const req = makeRequest("/api/2025-01-01", { accept: "*/*" });
    expect(negotiateFormat(req, new URL(req.url))).toBe("jpeg");
  });

  it("breaks equal q toward AVIF, then WebP, then JPEG", () => {
    const req = makeRequest("/api/2025-01-01", {
      accept: "image/jpeg;q=0.8, image/webp;q=0.8, image/avif;q=0.8",
    });
    expect(negotiateFormat(req, new URL(req.url))).toBe("avif");
  });
});

// ---------------------------------------------------------------------------
// Worker fetch handler — integration-style tests with mocked R2
// ---------------------------------------------------------------------------

describe("worker fetch handler", () => {
  const DATE = "2025-06-15";
  const DATE_PATH = "2025/06/15";

  let bucket: R2Bucket;
  let env: { BUCKET: R2Bucket; WEB_VITALS: AnalyticsEngineDataset; WEB_ERRORS: AnalyticsEngineDataset; ALLOWED_ORIGINS: string };

  beforeEach(() => {
    bucket = makeBucket({
      "latest.json": fakeR2Body({ date: DATE }),
      [`stylized/${DATE_PATH}.jpg`]: fakeR2Body("jpeg-bytes", "image/jpeg"),
      [`stylized/${DATE_PATH}.avif`]: fakeR2Body("avif-bytes", "image/avif"),
      [`stylized/${DATE_PATH}.webp`]: fakeR2Body("webp-bytes", "image/webp"),
      [`originals/${DATE_PATH}.jpg`]: fakeR2Body("orig-jpeg", "image/jpeg"),
      [`metadata/${DATE_PATH}.json`]: fakeR2Body({ title: "test" }),
    });
    env = { BUCKET: bucket, WEB_VITALS: makeAnalyticsDataset(), WEB_ERRORS: makeAnalyticsDataset(), ALLOWED_ORIGINS: "" };
  });

  // --- Vary header ---

  it("sets Vary: Accept on image responses", async () => {
    const res = await worker.fetch(makeRequest("/api/today"), env);
    expect(res.headers.get("Vary")).toBe("Accept");
  });

  // --- /api/today ---

  it("serves JPEG for /api/today by default", async () => {
    const res = await worker.fetch(makeRequest("/api/today"), env);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/jpeg");
  });

  it("serves AVIF for /api/today when Accept includes avif", async () => {
    const res = await worker.fetch(
      makeRequest("/api/today", { accept: "image/avif,image/webp,*/*" }),
      env,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/avif");
  });

  it("serves WebP for /api/today when Accept includes webp only", async () => {
    const res = await worker.fetch(
      makeRequest("/api/today", { accept: "image/webp,*/*" }),
      env,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/webp");
  });

  it("serves JPEG for /api/today?format=jpeg overriding Accept", async () => {
    const res = await worker.fetch(
      makeRequest("/api/today?format=jpeg", { accept: "image/avif,*/*" }),
      env,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/jpeg");
  });

  // --- /api/:date ---

  it("serves AVIF for /api/:date when Accept includes avif", async () => {
    const res = await worker.fetch(
      makeRequest(`/api/${DATE}`, { accept: "image/avif,*/*" }),
      env,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/avif");
  });

  it("serves JPEG for /api/:date by default", async () => {
    const res = await worker.fetch(makeRequest(`/api/${DATE}`), env);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/jpeg");
  });

  // --- /api/:date/original ---

  it("serves JPEG for /api/:date/original (only jpeg exists)", async () => {
    const res = await worker.fetch(
      makeRequest(`/api/${DATE}/original`, { accept: "image/avif,*/*" }),
      env,
    );
    expect(res.status).toBe(200);
    // avif not available for originals → falls back to JPEG
    expect(res.headers.get("Content-Type")).toBe("image/jpeg");
  });

  // --- fallback to JPEG when variant is missing ---

  it("falls back to JPEG when AVIF is unavailable", async () => {
    // Bucket with only JPEG for stylized
    const jpegOnly = makeBucket({
      "latest.json": fakeR2Body({ date: DATE }),
      [`stylized/${DATE_PATH}.jpg`]: fakeR2Body("jpeg-bytes", "image/jpeg"),
    });
    const res = await worker.fetch(
      makeRequest(`/api/${DATE}`, { accept: "image/avif,*/*" }),
      { BUCKET: jpegOnly, WEB_VITALS: makeAnalyticsDataset(), WEB_ERRORS: makeAnalyticsDataset(), ALLOWED_ORIGINS: "" },
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/jpeg");
  });

  it("returns 404 when no format is available at all", async () => {
    const emptyBucket = makeBucket({
      "latest.json": fakeR2Body({ date: DATE }),
    });
    const res = await worker.fetch(
      makeRequest(`/api/${DATE}`),
      { BUCKET: emptyBucket, WEB_VITALS: makeAnalyticsDataset(), WEB_ERRORS: makeAnalyticsDataset(), ALLOWED_ORIGINS: "" },
    );
    expect(res.status).toBe(404);
  });

  // --- JSON endpoints are unaffected ---

  it("JSON endpoints are not affected by format negotiation", async () => {
    const res = await worker.fetch(
      makeRequest(`/api/${DATE}.json`, { accept: "image/avif,*/*" }),
      env,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/json");
  });

  // --- ?format=webp on /api/:date ---

  it("?format=webp serves WebP for /api/:date", async () => {
    const res = await worker.fetch(
      makeRequest(`/api/${DATE}?format=webp`),
      env,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/webp");
  });
});

// ---------------------------------------------------------------------------
// ETag and conditional requests (If-None-Match / 304 Not Modified)
// ---------------------------------------------------------------------------

describe("variant resolution fixtures", () => {
  const DATE = "2025-06-15";
  const DATE_PATH = "2025/06/15";

  it.each([
    {
      name: "progressive=true prefers the progressive JPEG variant over AVIF negotiation",
      path: `/api/${DATE}?format=avif&progressive=true`,
      accept: "image/avif,image/webp,*/*",
      objects: {
        "latest.json": fakeR2Body({ date: DATE }),
        [`stylized/${DATE_PATH}.progressive.jpg`]: fakeR2Body("prog-bytes", "image/jpeg", '"prog-etag"', `stylized/${DATE_PATH}.progressive.jpg`),
        [`stylized/${DATE_PATH}.avif`]: fakeR2Body("avif-bytes", "image/avif", '"avif-etag"', `stylized/${DATE_PATH}.avif`),
      },
      expectedStatus: 200,
      expectedContentType: "image/jpeg",
      expectedVariant: "progressive",
    },
    {
      name: "strip=true prefers the stripped JPEG variant over AVIF negotiation",
      path: `/api/${DATE}?format=avif&strip=true`,
      accept: "image/avif,image/webp,*/*",
      objects: {
        "latest.json": fakeR2Body({ date: DATE }),
        [`stylized/${DATE_PATH}.stripped.jpg`]: fakeR2Body("strip-bytes", "image/jpeg", '"strip-etag"', `stylized/${DATE_PATH}.stripped.jpg`),
        [`stylized/${DATE_PATH}.avif`]: fakeR2Body("avif-bytes", "image/avif", '"avif-etag"', `stylized/${DATE_PATH}.avif`),
      },
      expectedStatus: 200,
      expectedContentType: "image/jpeg",
      expectedVariant: "stripped",
    },
    {
      name: "progressive=true falls back to baseline JPEG when the progressive variant is unavailable",
      path: `/api/${DATE}?format=avif&progressive=true`,
      accept: "image/avif,image/webp,*/*",
      objects: {
        "latest.json": fakeR2Body({ date: DATE }),
        [`stylized/${DATE_PATH}.jpg`]: fakeR2Body("jpeg-bytes", "image/jpeg", '"jpeg-etag"', `stylized/${DATE_PATH}.jpg`),
        // Present on purpose: the fallback used to negotiate this instead of JPEG.
        [`stylized/${DATE_PATH}.avif`]: fakeR2Body("avif-bytes", "image/avif", '"avif-etag"', `stylized/${DATE_PATH}.avif`),
      },
      expectedStatus: 200,
      expectedContentType: "image/jpeg",
      expectedVariant: "baseline",
    },
  ])("$name", async ({ path, accept, objects, expectedStatus, expectedContentType, expectedVariant }) => {
    const bucket = makeBucket(objects);
    const env = { BUCKET: bucket, WEB_VITALS: makeAnalyticsDataset(), WEB_ERRORS: makeAnalyticsDataset(), ALLOWED_ORIGINS: "" };

    const res = await worker.fetch(makeRequest(path, { accept }), env);

    expect(res.status).toBe(expectedStatus);
    expect(res.headers.get("Content-Type")).toBe(expectedContentType);
    expect(res.headers.get("X-Variant")).toBe(expectedVariant);
  });

  it("strip=true removes EXIF from the baseline JPEG when no stripped variant exists", async () => {
    const jpeg = jpegWithPrivacySegments();
    const key = `originals/${DATE_PATH}.jpg`;
    const bucket = makeBucket({
      [`${key}`]: bytesObject(jpeg, '"orig-etag"', key),
      [`originals/${DATE_PATH}.avif`]: fakeR2Body("avif-bytes", "image/avif", '"avif-etag"'),
    });
    const env = {
      BUCKET: bucket,
      WEB_VITALS: makeAnalyticsDataset(),
      WEB_ERRORS: makeAnalyticsDataset(),
      ALLOWED_ORIGINS: "",
    };
    const res = await worker.fetch(
      makeRequest(`/api/${DATE}/original?format=avif&strip=true`, { accept: "image/avif" }),
      env,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/jpeg");
    expect(res.headers.get("X-Variant")).toBe("stripped");
    expect(res.headers.get("ETag")).toBe('"strip-orig-etag"');
    const body = new Uint8Array(await res.arrayBuffer());
    const text = new TextDecoder().decode(body);
    expect(text).toContain("JFIF");
    expect(text).toContain("SCAN");
    expect(text).not.toContain("GPS:37.7749");
    expect(text).not.toContain("IPTC-SECRET");
    expect(body[0]).toBe(0xff);
    expect(body[1]).toBe(0xd8);
  });

  it("strip=true HEAD advertises the same ETag GET will, without reading the image", async () => {
    const key = `originals/${DATE_PATH}.jpg`;
    const bucket = makeBucket({
      [key]: bytesObject(jpegWithPrivacySegments(), '"orig-etag"', key),
    });
    const env = {
      BUCKET: bucket,
      WEB_VITALS: makeAnalyticsDataset(),
      WEB_ERRORS: makeAnalyticsDataset(),
      ALLOWED_ORIGINS: "",
    };
    const head = await worker.fetch(
      makeRequest(`/api/${DATE}/original?strip=true`, { method: "HEAD" }),
      env,
    );
    expect(head.status).toBe(200);
    expect(head.headers.get("ETag")).toBe('"strip-orig-etag"');
    expect(head.headers.get("X-Variant")).toBe("stripped");
    const gets = (bucket.get as ReturnType<typeof vi.fn>).mock.calls.map((c: unknown[]) => c[0]);
    expect(gets).not.toContain(key);

    const cached = await worker.fetch(
      new Request(`https://example.com/api/${DATE}/original?strip=true`, {
        headers: { "If-None-Match": '"strip-orig-etag"' },
      }),
      env,
    );
    expect(cached.status).toBe(304);
    expect(cached.headers.get("ETag")).toBe('"strip-orig-etag"');
  });

  it("strip=true wins over progressive=true so the response is not the EXIF-bearing progressive file", async () => {
    const key = `stylized/${DATE_PATH}.jpg`;
    const bucket = makeBucket({
      [key]: bytesObject(jpegWithPrivacySegments(), '"base-etag"', key),
      [`stylized/${DATE_PATH}.progressive.jpg`]: fakeR2Body(
        "progressive-still-has-exif",
        "image/jpeg",
        '"prog-etag"',
      ),
    });
    const env = {
      BUCKET: bucket,
      WEB_VITALS: makeAnalyticsDataset(),
      WEB_ERRORS: makeAnalyticsDataset(),
      ALLOWED_ORIGINS: "",
    };
    const res = await worker.fetch(
      makeRequest(`/api/${DATE}?strip=true&progressive=true`),
      env,
    );
    const text = await res.text();
    expect(res.headers.get("X-Variant")).toBe("stripped");
    expect(text).not.toContain("progressive-still-has-exif");
    expect(text).not.toContain("GPS:37.7749");
  });
});

describe("ETag and conditional requests", () => {
  const DATE = "2025-06-15";
  const DATE_PATH = "2025/06/15";
  const IMAGE_ETAG = '"abc123"';
  const META_ETAG = '"meta-etag"';
  const MANIFEST_ETAG = '"manifest-etag"';

  let bucket: R2Bucket;
  let env: { BUCKET: R2Bucket; WEB_VITALS: AnalyticsEngineDataset; WEB_ERRORS: AnalyticsEngineDataset; ALLOWED_ORIGINS: string };

  beforeEach(() => {
    bucket = makeBucket({
      "latest.json": fakeR2Body({ date: DATE }),
      [`stylized/${DATE_PATH}.jpg`]: fakeR2Body("jpeg-bytes", "image/jpeg", IMAGE_ETAG),
      [`stylized/${DATE_PATH}.avif`]: fakeR2Body("avif-bytes", "image/avif", '"avif-etag"'),
      [`originals/${DATE_PATH}.jpg`]: fakeR2Body("orig-jpeg", "image/jpeg", '"orig-etag"'),
      [`metadata/${DATE_PATH}.json`]: fakeR2Body({ title: "test" }, "application/json", META_ETAG),
      [`manifests/${DATE_PATH}.json`]: fakeR2Body({ variants: [] }, "application/json", MANIFEST_ETAG),
    });
    env = { BUCKET: bucket, WEB_VITALS: makeAnalyticsDataset(), WEB_ERRORS: makeAnalyticsDataset(), ALLOWED_ORIGINS: "" };
  });

  // --- ETag present in normal responses ---

  it("includes ETag header in image response for /api/:date", async () => {
    const res = await worker.fetch(makeRequest(`/api/${DATE}`), env);
    expect(res.status).toBe(200);
    expect(res.headers.get("ETag")).toBe(IMAGE_ETAG);
  });

  it("includes ETag header in image response for /api/today", async () => {
    const res = await worker.fetch(makeRequest("/api/today"), env);
    expect(res.status).toBe(200);
    expect(res.headers.get("ETag")).toBe(IMAGE_ETAG);
  });

  it("includes ETag header in JSON response for /api/:date.json", async () => {
    const res = await worker.fetch(makeRequest(`/api/${DATE}.json`), env);
    expect(res.status).toBe(200);
    expect(res.headers.get("ETag")).toBe(META_ETAG);
  });

  it("includes ETag header in manifest response for /api/:date.manifest.json", async () => {
    const res = await worker.fetch(makeRequest(`/api/${DATE}.manifest.json`), env);
    expect(res.status).toBe(200);
    expect(res.headers.get("ETag")).toBe(MANIFEST_ETAG);
  });

  // --- 304 Not Modified when If-None-Match matches ---

  it.each([
    { name: "GET /api/:date", method: "GET" },
    { name: "HEAD /api/:date", method: "HEAD" },
  ])("returns 304 for $name when If-None-Match matches ETag", async ({ method }) => {
    const req = new Request(`https://example.com/api/${DATE}`, {
      method,
      headers: { "If-None-Match": IMAGE_ETAG },
    });
    const res = await worker.fetch(req, env);
    expect(res.status).toBe(304);
    expect(res.headers.get("ETag")).toBe(IMAGE_ETAG);
    expect(res.body).toBeNull();
  });

  it("returns 304 for /api/today when If-None-Match matches ETag", async () => {
    const req = new Request("https://example.com/api/today", {
      headers: { "If-None-Match": IMAGE_ETAG },
    });
    const res = await worker.fetch(req, env);
    expect(res.status).toBe(304);
    expect(res.headers.get("ETag")).toBe(IMAGE_ETAG);
  });

  it("returns 304 for /api/:date.json when If-None-Match matches ETag", async () => {
    const req = new Request(`https://example.com/api/${DATE}.json`, {
      headers: { "If-None-Match": META_ETAG },
    });
    const res = await worker.fetch(req, env);
    expect(res.status).toBe(304);
    expect(res.headers.get("ETag")).toBe(META_ETAG);
  });

  it("returns 304 for /api/:date.manifest.json when If-None-Match matches ETag", async () => {
    const req = new Request(`https://example.com/api/${DATE}.manifest.json`, {
      headers: { "If-None-Match": MANIFEST_ETAG },
    });
    const res = await worker.fetch(req, env);
    expect(res.status).toBe(304);
  });

  // --- 200 with body when If-None-Match does not match ---

  it("returns 200 with body for /api/:date when If-None-Match does not match", async () => {
    const req = new Request(`https://example.com/api/${DATE}`, {
      headers: { "If-None-Match": '"stale-etag"' },
    });
    const res = await worker.fetch(req, env);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/jpeg");
    expect(res.headers.get("ETag")).toBe(IMAGE_ETAG);
  });

  it("returns 200 with body for /api/:date.json when If-None-Match does not match", async () => {
    const req = new Request(`https://example.com/api/${DATE}.json`, {
      headers: { "If-None-Match": '"stale-etag"' },
    });
    const res = await worker.fetch(req, env);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/json");
  });

  // --- head() used instead of get() for cache-hit conditional requests ---

  it("calls head() and NOT get() for the image key on a 304 cache hit", async () => {
    const req = new Request(`https://example.com/api/${DATE}`, {
      headers: { "If-None-Match": IMAGE_ETAG },
    });
    await worker.fetch(req, env);
    const imageKey = `stylized/${DATE_PATH}.jpg`;
    const getCalls: string[] = (bucket.get as ReturnType<typeof vi.fn>).mock.calls.map(
      (c: unknown[]) => c[0] as string,
    );
    const headCalls: string[] = (bucket.head as ReturnType<typeof vi.fn>).mock.calls.map(
      (c: unknown[]) => c[0] as string,
    );
    // head() must have been called for the image key
    expect(headCalls).toContain(imageKey);
    // get() must NOT have been called for the image key (only latest.json is allowed)
    expect(getCalls.filter((k) => k !== "latest.json")).not.toContain(imageKey);
  });

  it("calls head() then get() for the image key on a cache miss", async () => {
    const req = new Request(`https://example.com/api/${DATE}`, {
      headers: { "If-None-Match": '"stale-etag"' },
    });
    await worker.fetch(req, env);
    const imageKey = `stylized/${DATE_PATH}.jpg`;
    const getCalls: string[] = (bucket.get as ReturnType<typeof vi.fn>).mock.calls.map(
      (c: unknown[]) => c[0] as string,
    );
    const headCalls: string[] = (bucket.head as ReturnType<typeof vi.fn>).mock.calls.map(
      (c: unknown[]) => c[0] as string,
    );
    expect(headCalls).toContain(imageKey);
    expect(getCalls).toContain(imageKey);
  });

  // --- If-None-Match: * wildcard ---

  it("returns 304 when If-None-Match is * and resource exists", async () => {
    const req = new Request(`https://example.com/api/${DATE}`, {
      headers: { "If-None-Match": "*" },
    });
    const res = await worker.fetch(req, env);
    expect(res.status).toBe(304);
  });

  // --- 404 when resource is missing ---

  it("returns 404 when resource is missing and If-None-Match is present", async () => {
    const emptyBucket = makeBucket({ "latest.json": fakeR2Body({ date: DATE }) });
    const req = new Request(`https://example.com/api/${DATE}`, {
      headers: { "If-None-Match": IMAGE_ETAG },
    });
    const res = await worker.fetch(req, { BUCKET: emptyBucket, WEB_VITALS: makeAnalyticsDataset(), WEB_ERRORS: makeAnalyticsDataset(), ALLOWED_ORIGINS: "" });
    expect(res.status).toBe(404);
  });

  it("handles If-None-Match when an object has no httpEtag or an empty httpEtag", async () => {
    const noEtagObjects: Record<string, R2ObjectBody> = {
      [`metadata/${DATE_PATH}.json`]: fakeR2Body({ title: "no-etag" }, "application/json", undefined),
      [`manifests/${DATE_PATH}.json`]: fakeR2Body({ variants: [] }, "application/json", ""),
    };
    const customBucket = {
      get: vi.fn(async (key: string) => noEtagObjects[key] ?? null),
      list: listDaysOf(() => Object.keys(noEtagObjects)),
      head: vi.fn(async (key: string) => {
        const obj = noEtagObjects[key];
        if (!obj) return null;
        return { key, httpEtag: obj.httpEtag, httpMetadata: {} } as unknown as R2Object;
      }),
    } as unknown as R2Bucket;
    const customEnv = {
      BUCKET: customBucket,
      WEB_VITALS: makeAnalyticsDataset(),
      WEB_ERRORS: makeAnalyticsDataset(),
      ALLOWED_ORIGINS: "",
    };

    // Specific tag against undefined httpEtag must return 200, not crash with 503.
    const miss = await worker.fetch(
      new Request(`https://example.com/api/${DATE}.json`, {
        headers: { "If-None-Match": '"other"' },
      }),
      customEnv,
    );
    expect(miss.status).toBe(200);
    expect(miss.headers.get("ETag")).toBeNull();

    // Wildcard against undefined httpEtag returns 304 without emitting "ETag: undefined".
    const wildcard = await worker.fetch(
      new Request(`https://example.com/api/${DATE}.json`, {
        headers: { "If-None-Match": "*" },
      }),
      customEnv,
    );
    expect(wildcard.status).toBe(304);
    expect(wildcard.headers.get("ETag")).toBeNull();

    // Malformed empty/weak tag must not match an empty httpEtag.
    const emptyEtag = await worker.fetch(
      new Request(`https://example.com/api/${DATE}.manifest.json`, {
        headers: { "If-None-Match": "W/" },
      }),
      customEnv,
    );
    expect(emptyEtag.status).toBe(200);
  });

  it("handles commas and backslashes inside quoted ETags in If-None-Match", async () => {
    const commaEtag = '"a,b"';
    const backslashEtag = '"end\\"';
    const objects: Record<string, R2ObjectBody> = {
      [`metadata/${DATE_PATH}.json`]: fakeR2Body({ title: "comma" }, "application/json", commaEtag),
      [`manifests/${DATE_PATH}.json`]: fakeR2Body({ variants: [] }, "application/json", backslashEtag),
    };
    const customEnv = {
      BUCKET: makeBucket(objects),
      WEB_VITALS: makeAnalyticsDataset(),
      WEB_ERRORS: makeAnalyticsDataset(),
      ALLOWED_ORIGINS: "",
    };

    const singleComma = await worker.fetch(
      new Request(`https://example.com/api/${DATE}.json`, {
        headers: { "If-None-Match": '"a,b"' },
      }),
      customEnv,
    );
    expect(singleComma.status).toBe(304);

    const listComma = await worker.fetch(
      new Request(`https://example.com/api/${DATE}.json`, {
        headers: { "If-None-Match": '"x,y", W/"a,b"' },
      }),
      customEnv,
    );
    expect(listComma.status).toBe(304);

    // Backslash is literal in RFC 9110 §8.8.3 entity-tags, not a quote escape.
    const backslashMatch = await worker.fetch(
      new Request(`https://example.com/api/${DATE}.manifest.json`, {
        headers: { "If-None-Match": backslashEtag },
      }),
      customEnv,
    );
    expect(backslashMatch.status).toBe(304);

    const afterBackslash = await worker.fetch(
      new Request(`https://example.com/api/${DATE}.json`, {
        headers: { "If-None-Match": '"other\\", "a,b"' },
      }),
      customEnv,
    );
    expect(afterBackslash.status).toBe(304);

    // RFC 9110 §8.8.3 forbids whitespace between the weak indicator and quote.
    const spacedWeak = await worker.fetch(
      new Request(`https://example.com/api/${DATE}.json`, {
        headers: { "If-None-Match": 'W/ "a,b"' },
      }),
      customEnv,
    );
    expect(spacedWeak.status).toBe(200);
  });
});

// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Telemetry endpoints — /api/vitals and /api/err
// ---------------------------------------------------------------------------

const VITALS_PAYLOAD = JSON.stringify({
  name: "LCP",
  value: 1234,
  id: "v3-abc",
  rating: "good",
  navigationType: "navigate",
  url: "https://kevintcoughlin.com/",
});

const ERR_PAYLOAD = JSON.stringify({
  message: "Uncaught TypeError: foo is not a function",
  source: "https://kevintcoughlin.com/bauhaus.js",
  lineno: 42,
  colno: 7,
  stack: "TypeError: foo\n  at bar (bauhaus.js:42:7)",
});

describe("POST /api/vitals", () => {
  let env: ReturnType<typeof makeTelemetryEnv>;

  beforeEach(() => {
    env = makeTelemetryEnv();
  });

  it("returns 204 and writes a data point for an allowed origin", async () => {
    const req = new Request("https://example.com/api/vitals", {
      method: "POST",
      headers: { "Origin": ALLOWED_ORIGIN, "content-type": "application/json" },
      body: VITALS_PAYLOAD,
    });
    const res = await worker.fetch(req, env);
    expect(res.status).toBe(204);
    expect(res.body).toBeNull();
    expect((env.WEB_VITALS.writeDataPoint as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(1);
  });

  it("echoes the allowed origin in Access-Control-Allow-Origin", async () => {
    const req = new Request("https://example.com/api/vitals", {
      method: "POST",
      headers: { "Origin": ALLOWED_ORIGIN, "content-type": "application/json" },
      body: VITALS_PAYLOAD,
    });
    const res = await worker.fetch(req, env);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe(ALLOWED_ORIGIN);
  });

  it("returns 403 for a disallowed origin", async () => {
    const req = new Request("https://example.com/api/vitals", {
      method: "POST",
      headers: { "Origin": "https://evil.example.com", "content-type": "application/json" },
      body: VITALS_PAYLOAD,
    });
    const res = await worker.fetch(req, env);
    expect(res.status).toBe(403);
    expect((env.WEB_VITALS.writeDataPoint as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(0);
  });

  it("returns 405 for GET on /api/vitals", async () => {
    const req = new Request("https://example.com/api/vitals", {
      method: "GET",
      headers: { "Origin": ALLOWED_ORIGIN },
    });
    const res = await worker.fetch(req, env);
    expect(res.status).toBe(405);
  });

  it("returns 204 for OPTIONS preflight with allowed origin", async () => {
    const req = new Request("https://example.com/api/vitals", {
      method: "OPTIONS",
      headers: { "Origin": ALLOWED_ORIGIN },
    });
    const res = await worker.fetch(req, env);
    expect(res.status).toBe(204);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe(ALLOWED_ORIGIN);
    expect(res.headers.get("Access-Control-Allow-Methods")).toBe("POST");
    expect(res.headers.get("Access-Control-Allow-Headers")).toBe("content-type");
  });

  it("returns 403 for OPTIONS preflight with disallowed origin", async () => {
    const req = new Request("https://example.com/api/vitals", {
      method: "OPTIONS",
      headers: { "Origin": "https://evil.example.com" },
    });
    const res = await worker.fetch(req, env);
    expect(res.status).toBe(403);
  });

  it("returns 413 when body exceeds 4 KB", async () => {
    const req = new Request("https://example.com/api/vitals", {
      method: "POST",
      headers: { "Origin": ALLOWED_ORIGIN, "content-type": "application/json" },
      body: "x".repeat(4097),
    });
    const res = await worker.fetch(req, env);
    expect(res.status).toBe(413);
  });

  it("returns 400 for non-JSON body", async () => {
    const req = new Request("https://example.com/api/vitals", {
      method: "POST",
      headers: { "Origin": ALLOWED_ORIGIN, "content-type": "application/json" },
      body: "not json",
    });
    const res = await worker.fetch(req, env);
    expect(res.status).toBe(400);
  });

  it("writes correct blobs and doubles to WEB_VITALS", async () => {
    const req = new Request("https://example.com/api/vitals", {
      method: "POST",
      headers: { "Origin": ALLOWED_ORIGIN, "content-type": "application/json" },
      body: VITALS_PAYLOAD,
    });
    await worker.fetch(req, env);
    const call = (env.WEB_VITALS.writeDataPoint as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(call.blobs[0]).toBe("LCP");
    expect(call.blobs[1]).toBe("good");
    expect(call.blobs[2]).toBe("navigate");
    expect(call.blobs[3]).toBe("kevintcoughlin.com");
    expect(call.blobs[4]).toBe("/");
    expect(call.blobs[5]).toBe("desktop");
    expect(call.doubles[0]).toBe(1234);
    expect(call.indexes[0]).toBe("kevintcoughlin.com");
  });

  it("classifies mobile User-Agent as 'mobile' in blobs", async () => {
    const req = new Request("https://example.com/api/vitals", {
      method: "POST",
      headers: {
        "Origin": ALLOWED_ORIGIN,
        "content-type": "application/json",
        "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1",
      },
      body: VITALS_PAYLOAD,
    });
    await worker.fetch(req, env);
    const call = (env.WEB_VITALS.writeDataPoint as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(call.blobs[5]).toBe("mobile");
  });
});

describe("POST /api/err", () => {
  let env: ReturnType<typeof makeTelemetryEnv>;

  beforeEach(() => {
    env = makeTelemetryEnv();
  });

  it("returns 204 and writes a data point for an allowed origin", async () => {
    const req = new Request("https://example.com/api/err", {
      method: "POST",
      headers: { "Origin": ALLOWED_ORIGIN, "content-type": "application/json" },
      body: ERR_PAYLOAD,
    });
    const res = await worker.fetch(req, env);
    expect(res.status).toBe(204);
    expect((env.WEB_ERRORS.writeDataPoint as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(1);
  });

  it("returns 403 for a disallowed origin", async () => {
    const req = new Request("https://example.com/api/err", {
      method: "POST",
      headers: { "Origin": "https://evil.example.com", "content-type": "application/json" },
      body: ERR_PAYLOAD,
    });
    const res = await worker.fetch(req, env);
    expect(res.status).toBe(403);
    expect((env.WEB_ERRORS.writeDataPoint as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(0);
  });

  it("returns 405 for GET on /api/err", async () => {
    const req = new Request("https://example.com/api/err", {
      method: "GET",
      headers: { "Origin": ALLOWED_ORIGIN },
    });
    const res = await worker.fetch(req, env);
    expect(res.status).toBe(405);
  });

  it("returns 204 for OPTIONS preflight with allowed origin", async () => {
    const req = new Request("https://example.com/api/err", {
      method: "OPTIONS",
      headers: { "Origin": ALLOWED_ORIGIN },
    });
    const res = await worker.fetch(req, env);
    expect(res.status).toBe(204);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe(ALLOWED_ORIGIN);
  });

  it("returns 413 when body exceeds 4 KB", async () => {
    const req = new Request("https://example.com/api/err", {
      method: "POST",
      headers: { "Origin": ALLOWED_ORIGIN, "content-type": "application/json" },
      body: "x".repeat(4097),
    });
    const res = await worker.fetch(req, env);
    expect(res.status).toBe(413);
  });

  it("writes correct blobs and doubles to WEB_ERRORS", async () => {
    const req = new Request("https://example.com/api/err", {
      method: "POST",
      headers: { "Origin": ALLOWED_ORIGIN, "content-type": "application/json" },
      body: ERR_PAYLOAD,
    });
    await worker.fetch(req, env);
    const call = (env.WEB_ERRORS.writeDataPoint as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(call.blobs[0]).toBe("Uncaught TypeError: foo is not a function");
    expect(call.blobs[1]).toBe("https://kevintcoughlin.com/bauhaus.js");
    expect(call.blobs[2]).toBe("kevintcoughlin.com");
    expect(call.blobs[3]).toBe("/bauhaus.js");
    expect(call.blobs[4]).toBe("desktop");
    expect(call.doubles[0]).toBe(42);
    expect(call.doubles[1]).toBe(7);
    expect(call.indexes[0]).toBe("kevintcoughlin.com");
  });

  it("classifies mobile User-Agent as 'mobile' in blobs", async () => {
    const req = new Request("https://example.com/api/err", {
      method: "POST",
      headers: {
        "Origin": ALLOWED_ORIGIN,
        "content-type": "application/json",
        "User-Agent": "Mozilla/5.0 (Android 14; Mobile; rv:131.0) Gecko/131.0 Firefox/131.0",
      },
      body: ERR_PAYLOAD,
    });
    await worker.fetch(req, env);
    const call = (env.WEB_ERRORS.writeDataPoint as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(call.blobs[4]).toBe("mobile");
  });
});

// ---------------------------------------------------------------------------
// HEAD method support
// ---------------------------------------------------------------------------

describe("HEAD method support", () => {
  const DATE = "2025-06-15";
  const DATE_PATH = "2025/06/15";
  const IMAGE_ETAG = '"abc123"';
  const META_ETAG = '"meta-etag"';
  const MANIFEST_ETAG = '"manifest-etag"';

  let bucket: R2Bucket;
  let env: { BUCKET: R2Bucket; WEB_VITALS: AnalyticsEngineDataset; WEB_ERRORS: AnalyticsEngineDataset; ALLOWED_ORIGINS: string };

  beforeEach(() => {
    bucket = makeBucket({
      "latest.json": fakeR2Body({ date: DATE }),
      [`stylized/${DATE_PATH}.jpg`]: fakeR2Body("jpeg-bytes", "image/jpeg", IMAGE_ETAG),
      [`stylized/${DATE_PATH}.avif`]: fakeR2Body("avif-bytes", "image/avif", '"avif-etag"'),
      [`originals/${DATE_PATH}.jpg`]: fakeR2Body("orig-jpeg", "image/jpeg", '"orig-etag"'),
      [`metadata/${DATE_PATH}.json`]: fakeR2Body({ title: "test" }, "application/json", META_ETAG),
      [`manifests/${DATE_PATH}.json`]: fakeR2Body({ variants: [] }, "application/json", MANIFEST_ETAG),
    });
    env = { BUCKET: bucket, WEB_VITALS: makeAnalyticsDataset(), WEB_ERRORS: makeAnalyticsDataset(), ALLOWED_ORIGINS: "" };
  });

  it("HEAD /api/today returns 200 with no body", async () => {
    const res = await worker.fetch(makeRequest("/api/today", { method: "HEAD" }), env);
    expect(res.status).toBe(200);
    expect(res.body).toBeNull();
  });

  it("HEAD /api/today returns same Content-Type as GET", async () => {
    const get = await worker.fetch(makeRequest("/api/today"), env);
    const head = await worker.fetch(makeRequest("/api/today", { method: "HEAD" }), env);
    expect(head.headers.get("Content-Type")).toBe(get.headers.get("Content-Type"));
  });

  it("HEAD /api/today returns same Cache-Control as GET", async () => {
    const get = await worker.fetch(makeRequest("/api/today"), env);
    const head = await worker.fetch(makeRequest("/api/today", { method: "HEAD" }), env);
    expect(head.headers.get("Cache-Control")).toBe(get.headers.get("Cache-Control"));
  });

  it("HEAD /api/today returns same ETag as GET", async () => {
    const get = await worker.fetch(makeRequest("/api/today"), env);
    const head = await worker.fetch(makeRequest("/api/today", { method: "HEAD" }), env);
    expect(head.headers.get("ETag")).toBe(get.headers.get("ETag"));
  });

  it("HEAD /api/today returns Vary: Accept", async () => {
    const res = await worker.fetch(makeRequest("/api/today", { method: "HEAD" }), env);
    expect(res.headers.get("Vary")).toBe("Accept");
  });

  it("HEAD /api/today respects Accept header for Content-Type negotiation", async () => {
    const res = await worker.fetch(
      makeRequest("/api/today", { method: "HEAD", accept: "image/avif,*/*" }),
      env,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/avif");
    expect(res.body).toBeNull();
  });

  it("HEAD /api/:date returns 200 with no body", async () => {
    const res = await worker.fetch(makeRequest(`/api/${DATE}`, { method: "HEAD" }), env);
    expect(res.status).toBe(200);
    expect(res.body).toBeNull();
  });

  it("HEAD /api/:date/original returns 200 with no body", async () => {
    const res = await worker.fetch(makeRequest(`/api/${DATE}/original`, { method: "HEAD" }), env);
    expect(res.status).toBe(200);
    expect(res.body).toBeNull();
  });

  it("HEAD /api/today.json returns 200 with no body", async () => {
    const res = await worker.fetch(makeRequest("/api/today.json", { method: "HEAD" }), env);
    expect(res.status).toBe(200);
    expect(res.body).toBeNull();
    expect(res.headers.get("Content-Type")).toBe("application/json");
  });

  it("HEAD /api/today.manifest.json returns 200 with no body", async () => {
    const res = await worker.fetch(makeRequest("/api/today.manifest.json", { method: "HEAD" }), env);
    expect(res.status).toBe(200);
    expect(res.body).toBeNull();
    expect(res.headers.get("Content-Type")).toBe("application/json");
  });

  it("HEAD /api/:date.json returns 200 with no body", async () => {
    const res = await worker.fetch(makeRequest(`/api/${DATE}.json`, { method: "HEAD" }), env);
    expect(res.status).toBe(200);
    expect(res.body).toBeNull();
    expect(res.headers.get("Content-Type")).toBe("application/json");
  });

  it("HEAD /api/:date.manifest.json returns 200 with no body", async () => {
    const res = await worker.fetch(makeRequest(`/api/${DATE}.manifest.json`, { method: "HEAD" }), env);
    expect(res.status).toBe(200);
    expect(res.body).toBeNull();
    expect(res.headers.get("Content-Type")).toBe("application/json");
  });

  it("HEAD uses head() and never get() for image data", async () => {
    await worker.fetch(makeRequest("/api/today", { method: "HEAD" }), env);
    const imageKey = `stylized/${DATE_PATH}.jpg`;
    const getCalls: string[] = (bucket.get as ReturnType<typeof vi.fn>).mock.calls.map(
      (c: unknown[]) => c[0] as string,
    );
    const headCalls: string[] = (bucket.head as ReturnType<typeof vi.fn>).mock.calls.map(
      (c: unknown[]) => c[0] as string,
    );
    expect(headCalls).toContain(imageKey);
    expect(getCalls.filter((k) => k !== "latest.json")).not.toContain(imageKey);
  });

  it("HEAD returns 404 when resource is missing", async () => {
    const emptyBucket = makeBucket({ "latest.json": fakeR2Body({ date: DATE }) });
    const res = await worker.fetch(
      makeRequest(`/api/${DATE}`, { method: "HEAD" }),
      { BUCKET: emptyBucket, WEB_VITALS: makeAnalyticsDataset(), WEB_ERRORS: makeAnalyticsDataset(), ALLOWED_ORIGINS: "" },
    );
    expect(res.status).toBe(404);
  });

  it("HEAD /api/today returns Accept-CH header", async () => {
    const res = await worker.fetch(makeRequest("/api/today", { method: "HEAD" }), env);
    expect(res.headers.get("Accept-CH")).toBe("DPR, Width, Viewport-Width");
  });
});

// ---------------------------------------------------------------------------
// Cache-Control contract
// ---------------------------------------------------------------------------

describe("cache headers", () => {
  const TODAY = "2026-01-02";

  function env(objects: Record<string, R2ObjectBody | undefined>) {
    return {
      BUCKET: makeBucket({
        "latest.json": fakeR2Body({ date: TODAY }),
        ...objects,
      }),
      WEB_VITALS: { writeDataPoint() {} } as unknown as AnalyticsEngineDataset,
      WEB_ERRORS: { writeDataPoint() {} } as unknown as AnalyticsEngineDataset,
      ALLOWED_ORIGINS: "",
    };
  }

  // s-maxage must stay under the 24h publish interval. At 86400 an edge PoP
  // that filled shortly before the 04:00 UTC run kept serving the previous
  // day's artwork for another full day.
  it("keeps /api/today shared-cacheable for less than a publish interval", async () => {
    const e = env({ "stylized/2026/01/02.jpg": fakeR2Body("img", "image/jpeg") });
    const res = await worker.fetch(makeRequest("/api/today"), e);
    const cc = res.headers.get("Cache-Control")!;

    const sMaxAge = Number(/s-maxage=(\d+)/.exec(cc)?.[1]);
    expect(sMaxAge).toBeLessThan(86400);
    expect(cc).not.toContain("immutable");
  });

  // The Worker prefers the header R2 stored on the object, so its own constant
  // is only a fallback. Fixtures used to leave httpMetadata.cacheControl unset,
  // which meant the tests exercised the fallback exclusively and a divergence
  // between the pipeline's header and this one could not be observed.
  it("prefers the Cache-Control stored on the object for dated routes", async () => {
    // Deliberately unlike IMMUTABLE_CACHE: if this matched the fallback, the
    // assertion would hold whichever branch ran and prove nothing.
    const stored = "public, max-age=42, s-maxage=42";
    const obj = fakeR2Body("img", "image/jpeg");
    (obj as unknown as { httpMetadata: R2HTTPMetadata }).httpMetadata = {
      contentType: "image/jpeg",
      cacheControl: stored,
    } as R2HTTPMetadata;

    const e = env({ "stylized/2026/01/02.jpg": obj });
    const res = await worker.fetch(makeRequest(`/api/${TODAY}`), e);
    expect(res.headers.get("Cache-Control")).toBe(stored);
  });

  it("falls back to its own immutable constant when R2 stored none", async () => {
    const e = env({ "stylized/2025/12/25.jpg": fakeR2Body("img", "image/jpeg") });
    const res = await worker.fetch(makeRequest("/api/2025-12-25"), e);
    expect(res.headers.get("Cache-Control")).toContain("immutable");
  });

  // A 304 with no Cache-Control lets a cache substitute its own heuristic for
  // how long the stored copy stays fresh, and no Vary loses the fact that the
  // resource is negotiated on Accept.
  it("carries Cache-Control and Vary on a 304", async () => {
    const obj = fakeR2Body("img", "image/jpeg", '"abc123"');
    const e = env({ "stylized/2026/01/02.jpg": obj });
    const res = await worker.fetch(
      new Request("https://example.com/api/today", { headers: { "If-None-Match": '"abc123"' } }),
      e,
    );
    expect(res.status).toBe(304);
    expect(res.headers.get("Cache-Control")).toBeTruthy();
    expect(res.headers.get("Vary")).toBe("Accept");
  });

  it("uses the today policy on a 304 for /api/today, not the immutable one", async () => {
    const obj = fakeR2Body("img", "image/jpeg", '"abc123"');
    const e = env({ "stylized/2026/01/02.jpg": obj });
    const res = await worker.fetch(
      new Request("https://example.com/api/today", { headers: { "If-None-Match": '"abc123"' } }),
      e,
    );
    expect(res.headers.get("Cache-Control")).not.toContain("immutable");
  });
});

describe("telemetry bodies that are valid JSON but not a report", () => {
  it.each([
    ["/api/vitals", "null"],
    ["/api/vitals", "[]"],
    ["/api/vitals", '"s"'],
    ["/api/err", "null"],
  ])("%s with %s is a 400, not a 503", async (path, body) => {
    const env = makeTelemetryEnv();
    const res = await worker.fetch(
      new Request(`https://example.com${path}`, {
        method: "POST",
        headers: { Origin: ALLOWED_ORIGIN, "content-type": "application/json" },
        body,
      }),
      env,
    );
    expect(res.status).toBe(400);
  });

  it.each([
    '{"name":{"toString":1},"value":{"valueOf":"x","toString":"y"},"url":{"toString":1}}',
    '{"message":{"toString":1},"source":[1],"lineno":{"valueOf":1}}',
  ])("drops fields String() and Number() can't convert: %s", async (body) => {
    const env = makeTelemetryEnv();
    for (const path of ["/api/vitals", "/api/err"]) {
      const res = await worker.fetch(
        new Request(`https://example.com${path}`, {
          method: "POST",
          headers: { Origin: ALLOWED_ORIGIN, "content-type": "application/json" },
          body,
        }),
        env,
      );
      expect(res.status).toBe(204);
    }
  });
});
