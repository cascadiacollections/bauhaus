/**
 * Route hardening: impossible and future dates, the archive's dates.json,
 * CORS for conditional requests, 405s, 304 headers and the telemetry body
 * limit. Each test failed before its fix.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import worker, { truncateUtf8 } from "../src/index";
import { checkDataPoint } from "./fuzz/analytics";
import { publish, serve, type Bytes } from "./fuzz/github";

const TODAY = "2026-11-08";
const PREV = "2026-11-07";
const ORIGIN = "https://kevintcoughlin.com";

function env() {
  return {
    ASSETS_REPO: "cascadiacollections/bauhaus",
    // As strict as production's writeDataPoint, which throws past its limits.
    WEB_VITALS: { writeDataPoint: vi.fn(checkDataPoint) } as unknown as AnalyticsEngineDataset,
    WEB_ERRORS: { writeDataPoint: vi.fn(checkDataPoint) } as unknown as AnalyticsEngineDataset,
    ALLOWED_ORIGINS: ORIGIN,
  };
}

function req(path: string, init: RequestInit = {}) {
  return new Request(`https://bauhaus.example${path}`, init);
}

let files: Map<string, Bytes>;

beforeAll(async () => {
  const day = (date: string, dates: string[]) => ({
    date,
    dates,
    assets: {
      "stylized.jpg": `stylized-${date}`,
      "metadata.json": JSON.stringify({ title: `Art ${date}`, published_date: date }),
    },
  });
  // A dates.json can only list days up to its own: a later entry is not a
  // day that exists, whatever the snapshot says.
  files = await publish([day(TODAY, [TODAY, PREV, "2099-01-01", "2026-11-09"]), day(PREV, [PREV])]);
});

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse(`${TODAY}T12:00:00Z`), toFake: ["Date"] });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("dates that cannot have been published", () => {
  it.each([
    "/api/2026-02-30",
    "/api/2027-02-29.json",
    "/api/2026-13-45/original",
    "/api/0000-00-00.manifest.json",
    "/api/2026-04-31.json.sig",
    "/api/9999-12-31",
    "/api/2026-11-10.json",
    "/api/2099-01-01",
  ])("%s is a 404 without a request to GitHub", async (path) => {
    const upstream = serve(files);
    const res = await worker.fetch(req(path), env());
    expect(res.status).toBe(404);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(upstream.requested).toEqual([]);
  });

  it.each(["/api/2026-11-07", "/api/2024-02-29.json", "/api/1999-01-01", "/api/2026-11-09"])(
    "%s, a real day up to tomorrow, is checked against the archive index",
    async (path) => {
      const upstream = serve(files);
      await worker.fetch(req(path), env());
      expect(upstream.requested.length).toBeGreaterThan(0);
    },
  );

  it("serves a published day", async () => {
    serve(files);
    const res = await worker.fetch(req(`/api/${PREV}`), env());
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(`stylized-${PREV}`);
  });

  it.each(["2026-13-45", "2027-02-29", "0000-00-00"])("archive ?before=%s is a 400", async (before) => {
    serve(files);
    const res = await worker.fetch(req(`/api/archive?before=${before}`), env());
    expect(res.status).toBe(400);
  });

  it("archive ?before= accepts a leap day", async () => {
    serve(files);
    const res = await worker.fetch(req("/api/archive?before=2028-02-29"), env());
    expect(res.status).toBe(200);
  });

  it("leaves dates after the latest day out of the archive and the feed", async () => {
    serve(files);
    const archive = await worker.fetch(req("/api/archive"), env());
    expect(await archive.json()).toEqual({ dates: [TODAY, PREV], count: 2, total: 2, oldest: PREV });
    const feed = await (await worker.fetch(req("/api/feed.atom"), env())).text();
    expect(feed).not.toContain("2099-01-01");
    expect(feed).not.toContain("/api/2026-11-09");
  });
});

describe("CORS for clients that revalidate", () => {
  it("a preflight allows the conditional and range request headers", async () => {
    const res = await worker.fetch(
      req("/api/today.json", {
        method: "OPTIONS",
        headers: {
          Origin: "https://example.org",
          "Access-Control-Request-Method": "GET",
          "Access-Control-Request-Headers": "if-none-match,if-modified-since",
        },
      }),
      env(),
    );
    expect(res.status).toBe(204);
    const allowed = (res.headers.get("Access-Control-Allow-Headers") ?? "").toLowerCase().split(/\s*,\s*/);
    expect(allowed).toEqual(expect.arrayContaining(["if-none-match", "if-modified-since"]));
  });

  it("exposes the validators and the variant to cross-origin scripts", async () => {
    serve(files);
    for (const path of ["/api/today", "/api/today.json", "/api/feed.atom"]) {
      const res = await worker.fetch(req(path), env());
      expect(res.status, path).toBe(200);
      expect(res.headers.get("ETag"), path).toBeTruthy();
      const exposed = (res.headers.get("Access-Control-Expose-Headers") ?? "").toLowerCase().split(/\s*,\s*/);
      expect(exposed, path).toEqual(expect.arrayContaining(["etag"]));
    }
    const image = await worker.fetch(req("/api/today"), env());
    expect((image.headers.get("Access-Control-Expose-Headers") ?? "").toLowerCase()).toContain("x-variant");
  });
});

it.each(["POST", "PUT", "DELETE", "PATCH"])("a %s to a read route is a 405 naming the allowed methods", async (method) => {
  const res = await worker.fetch(req("/api/today", { method }), env());
  expect(res.status).toBe(405);
  expect(res.headers.get("Allow")).toBe("GET, HEAD, OPTIONS");
});

describe("a 304 describes the same response as the 200", () => {
  it.each([`/api/${PREV}.json`, "/api/today.json", `/api/${PREV}.manifest.json`])("%s", async (path) => {
    const manifest = await publish([
      {
        date: PREV,
        dates: [PREV],
        assets: { "metadata.json": "{}", "manifest.json": "{}", "stylized.jpg": "s" },
      },
    ]);
    serve(manifest);
    vi.setSystemTime(Date.parse(`${PREV}T12:00:00Z`));
    const ok = await worker.fetch(req(path), env());
    expect(ok.status).toBe(200);
    const etag = ok.headers.get("ETag")!;
    const notModified = await worker.fetch(req(path, { headers: { "If-None-Match": etag } }), env());
    expect(notModified.status).toBe(304);
    for (const header of ["ETag", "Cache-Control", "Vary"]) {
      expect(notModified.headers.get(header), header).toBe(ok.headers.get(header));
    }
  });
});

describe("telemetry body limit", () => {
  function endless(onPull: () => void): ReadableStream<Uint8Array> {
    const chunk = new Uint8Array(1024).fill(0x20);
    return new ReadableStream({
      pull(controller) {
        onPull();
        controller.enqueue(chunk);
      },
    });
  }

  it("stops reading a body with no Content-Length once it passes the limit", async () => {
    let pulls = 0;
    const res = await worker.fetch(
      req("/api/vitals", {
        method: "POST",
        headers: { Origin: ORIGIN, "Content-Type": "application/json" },
        body: endless(() => pulls++),
        // @ts-expect-error -- undici needs this for a stream body; workerd ignores it.
        duplex: "half",
      }),
      env(),
    );
    expect(res.status).toBe(413);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe(ORIGIN);
    expect(pulls).toBeLessThan(16);
  });

  it("counts the limit in bytes, not UTF-16 units", async () => {
    // 2,000 three-byte characters: 6,000 bytes but only 2,000 string units.
    const body = JSON.stringify({ name: "LCP", value: 1, rating: "€".repeat(2000) });
    const res = await worker.fetch(
      req("/api/vitals", {
        method: "POST",
        headers: { Origin: ORIGIN, "Content-Type": "application/json" },
        body: new Blob([body]).stream(),
        // @ts-expect-error -- see above.
        duplex: "half",
      }),
      env(),
    );
    expect(res.status).toBe(413);
  });

  it("still accepts a body within the limit", async () => {
    const e = env();
    const res = await worker.fetch(
      req("/api/vitals", {
        method: "POST",
        headers: { Origin: ORIGIN, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "LCP", value: 1.5, rating: "good", url: "https://kevintcoughlin.com/" }),
      }),
      e,
    );
    expect(res.status).toBe(204);
    expect(e.WEB_VITALS.writeDataPoint).toHaveBeenCalledOnce();
  });
});

describe("paths the suites above leave out", () => {
  it("refuses a declared Content-Length over the limit without reading the body", async () => {
    let pulls = 0;
    const res = await worker.fetch(
      req("/api/err", {
        method: "POST",
        headers: { Origin: ORIGIN, "Content-Length": "4097" },
        body: new ReadableStream({ pull: () => void pulls++ }),
        // @ts-expect-error -- see above.
        duplex: "half",
      }),
      env(),
    );
    expect(res.status).toBe(413);
    // A stream pulls once on its own to fill its queue; the Worker reads nothing.
    expect(pulls).toBeLessThanOrEqual(1);
  });

  it("answers a POST with no body as a bad request", async () => {
    const res = await worker.fetch(req("/api/vitals", { method: "POST", headers: { Origin: ORIGIN } }), env());
    expect(res.status).toBe(400);
  });

  it("?progressive=true falls back to the baseline JPEG on HEAD and GET, and 404s without one", async () => {
    serve(files);
    const head = await worker.fetch(req(`/api/${PREV}?progressive=true`, { method: "HEAD" }), env());
    expect(head.status).toBe(200);
    expect(head.headers.get("X-Variant")).toBe("baseline");
    const get = await worker.fetch(req(`/api/${PREV}?progressive=true`), env());
    expect(await get.text()).toBe(`stylized-${PREV}`);
    for (const method of ["HEAD", "GET"]) {
      const missing = await worker.fetch(req(`/api/${PREV}/original?progressive=true`, { method }), env());
      expect(missing.status, method).toBe(404);
    }
  });
});

describe("telemetry fits Analytics Engine and says how it varies", () => {
  const post = (path: string, body: unknown) =>
    req(path, {
      method: "POST",
      headers: { Origin: ORIGIN, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

  it("stores a report whose page host is longer than the 96-byte index", async () => {
    // writeDataPoint threw "Size of indexes[0] exceeds 96 bytes", answered as a 503.
    const host = `${"a".repeat(120)}.example`;
    for (const [path, body] of [
      ["/api/vitals", { name: "LCP", value: 1, rating: "good", url: `https://${host}/` }],
      ["/api/err", { message: "boom", source: `https://${host}/app.js`, lineno: 1, colno: 1 }],
    ] as const) {
      const e = env();
      const res = await worker.fetch(post(path, body), e);
      expect(res.status, path).toBe(204);
      const dataset = path === "/api/vitals" ? e.WEB_VITALS : e.WEB_ERRORS;
      const point = (dataset.writeDataPoint as ReturnType<typeof vi.fn>).mock.calls[0][0] as AnalyticsEngineDataPoint;
      expect(point.indexes).toEqual(["a".repeat(96)]);
    }
  });

  it("truncates on a code point boundary, within the byte budget", () => {
    expect(truncateUtf8("ab", 5)).toBe("ab");
    expect(truncateUtf8("€€", 5)).toBe("€");
    expect(truncateUtf8("a😀", 4)).toBe("a");
    expect(truncateUtf8("😀", 0)).toBe("");
  });

  it("every telemetry answer carries Vary: Origin, and a 405 lists what is allowed", async () => {
    const cases: [Request, number][] = [
      [post("/api/vitals", { name: "LCP" }), 204],
      [req("/api/vitals", { method: "POST", headers: { Origin: "https://evil.example" }, body: "{}" }), 403],
      [req("/api/err", { method: "OPTIONS", headers: { Origin: ORIGIN } }), 204],
      [req("/api/err", { method: "OPTIONS", headers: { Origin: "https://evil.example" } }), 403],
      [req("/api/err"), 405],
    ];
    for (const [request, status] of cases) {
      const res = await worker.fetch(request, env());
      const label = `${request.method} ${request.url}`;
      expect(res.status, label).toBe(status);
      expect(res.headers.get("Vary"), label).toBe("Origin");
    }
    const res = await worker.fetch(req("/api/vitals"), env());
    expect(res.headers.get("Allow")).toBe("POST, OPTIONS");
  });
});
