import { afterEach, describe, expect, it, vi } from "vitest";

import worker, {
  classifyUA,
  dateFromMetadataKey,
  getAllowedOrigins,
  hasInvalidFormat,
  isProgressive,
  isStrip,
} from "../src/index";
import { listDaysOf } from "./archive-list";

describe("worker helper utilities", () => {
  it("detects mobile user agents", () => {
    expect(classifyUA("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)")).toBe("mobile");
    expect(classifyUA("Mozilla/5.0 (Linux; Android 14; Pixel 8)")).toBe("mobile");
  });

  it("detects desktop user agents", () => {
    expect(classifyUA("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36")).toBe("desktop");
    expect(classifyUA("Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5)")).toBe("desktop");
  });

  it("parses progressive and strip query flags", () => {
    expect(isProgressive(new URL("https://example.com/api/today?progressive=true"))).toBe(true);
    expect(isProgressive(new URL("https://example.com/api/today"))).toBe(false);
    expect(isStrip(new URL("https://example.com/api/today?strip=true"))).toBe(true);
    expect(isStrip(new URL("https://example.com/api/today"))).toBe(false);
  });

  it("uses configured allowed origins and trims whitespace", () => {
    const env = {
      ALLOWED_ORIGINS: "https://example.com, https://cdn.example.com , https://api.example.com",
    } as Parameters<typeof getAllowedOrigins>[0];

    expect([...getAllowedOrigins(env)]).toEqual([
      "https://example.com",
      "https://cdn.example.com",
      "https://api.example.com",
    ]);
  });

  it("falls back to the default allowed origins when none are configured", () => {
    const env = { ALLOWED_ORIGINS: "" } as Parameters<typeof getAllowedOrigins>[0];

    expect([...getAllowedOrigins(env)]).toEqual([
      "https://kevintcoughlin.com",
      "https://www.kevintcoughlin.com",
    ]);
  });
});

describe("upstream failure handling", () => {
  // Every not-found path returns JSON with CORS headers. An unhandled throw
  // would surface as a bare 500 with none, which a browser reports only as an
  // opaque CORS failure — exactly when the API is already unhealthy.
  function envWith(bucket: Partial<R2Bucket>) {
    return {
      BUCKET: bucket as R2Bucket,
      WEB_VITALS: { writeDataPoint() {} } as unknown as AnalyticsEngineDataset,
      WEB_ERRORS: { writeDataPoint() {} } as unknown as AnalyticsEngineDataset,
      ALLOWED_ORIGINS: "",
    };
  }

  const emptyBucket = envWith({
    get: async () => null,
    head: async () => null,
  });

  const brokenBucket = envWith({
    get: async () => {
      throw new Error("R2 is down");
    },
    head: async () => {
      throw new Error("R2 is down");
    },
  });

  it("returns 404 with CORS when latest.json is missing", async () => {
    const res = await worker.fetch(new Request("https://x/api/today"), emptyBucket);
    expect(res.status).toBe(404);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(await res.json()).toEqual({ error: "No artwork published yet" });
  });

  it("returns 404 for today.json and today.manifest.json too", async () => {
    for (const path of ["/api/today.json", "/api/today.manifest.json"]) {
      const res = await worker.fetch(new Request(`https://x${path}`), emptyBucket);
      expect(res.status).toBe(404);
      expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    }
  });

  it("returns 503 with CORS when R2 throws", async () => {
    const res = await worker.fetch(new Request("https://x/api/today"), brokenBucket);
    expect(res.status).toBe(503);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(await res.json()).toEqual({ error: "Upstream storage unavailable" });
  });

  it("does not mask a genuine R2 fault as a 404", async () => {
    const res = await worker.fetch(new Request(`https://x/api/2026-01-02`), brokenBucket);
    expect(res.status).toBe(503);
  });
});

describe("format parameter validation", () => {
  it("accepts the supported values", () => {
    for (const value of ["avif", "webp", "jpeg", "auto", "AVIF", "Auto"]) {
      expect(hasInvalidFormat(new URL(`https://x/api/today?format=${value}`))).toBe(false);
    }
  });

  it("accepts an absent format parameter", () => {
    expect(hasInvalidFormat(new URL("https://x/api/today"))).toBe(false);
  });

  // A typo used to fall through to Accept negotiation, so ?format=png behaved
  // exactly like ?format=auto and the caller never learned it was ignored.
  it("rejects unsupported values", () => {
    for (const value of ["png", "jpg", "gif", ""]) {
      expect(hasInvalidFormat(new URL(`https://x/api/today?format=${value}`))).toBe(true);
    }
  });
});

describe("response contract", () => {
  function envWith(bucket: Partial<R2Bucket>) {
    return {
      BUCKET: bucket as R2Bucket,
      WEB_VITALS: { writeDataPoint() {} } as unknown as AnalyticsEngineDataset,
      WEB_ERRORS: { writeDataPoint() {} } as unknown as AnalyticsEngineDataset,
      ALLOWED_ORIGINS: "",
    };
  }

  const emptyBucket = envWith({ get: async () => null, head: async () => null });

  // 405 used to be text/plain with no CORS headers, so a browser saw an opaque
  // CORS error rather than the JSON shape every other failure returns.
  it("returns 405 as JSON with CORS", async () => {
    const res = await worker.fetch(
      new Request("https://x/api/today", { method: "DELETE" }),
      emptyBucket,
    );
    expect(res.status).toBe(405);
    expect(res.headers.get("Content-Type")).toBe("application/json");
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(await res.json()).toEqual({ error: "Method not allowed" });
  });

  it("returns 400 with CORS for an unsupported format", async () => {
    const res = await worker.fetch(new Request("https://x/api/today?format=png"), emptyBucket);
    expect(res.status).toBe(400);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(await res.json()).toEqual({
      error: "Unsupported format. Use avif, webp, jpeg, or auto",
    });
  });

  it("validates format before resolving the date, so a bad format never hits R2", async () => {
    let reads = 0;
    const counting = envWith({
      get: async () => {
        reads += 1;
        return null;
      },
      head: async () => null,
    });
    await worker.fetch(new Request("https://x/api/today?format=png"), counting);
    expect(reads).toBe(0);
  });

  it("returns 404 as no-store so a later publish is visible", async () => {
    const res = await worker.fetch(new Request("https://x/api/today"), emptyBucket);
    expect(res.status).toBe(404);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  });
});

describe("health endpoint", () => {
  function envWith(bucket: Partial<R2Bucket>) {
    return {
      BUCKET: bucket as R2Bucket,
      WEB_VITALS: { writeDataPoint() {} } as unknown as AnalyticsEngineDataset,
      WEB_ERRORS: { writeDataPoint() {} } as unknown as AnalyticsEngineDataset,
      ALLOWED_ORIGINS: "",
    };
  }

  function bucketWithLatest(dateStr: string) {
    return envWith({
      get: async (key: string) =>
        key === "latest.json"
          ? ({ json: async () => ({ date: dateStr }) } as unknown as R2ObjectBody)
          : null,
      head: async () => null,
    });
  }

  // Health depends on the UTC hour, so every case pins the clock.
  const TODAY = "2026-11-08";
  const YESTERDAY = "2026-11-07";

  function at(time: string) {
    vi.useFakeTimers({ now: Date.parse(`${TODAY}T${time}Z`), toFake: ["Date"] });
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  async function health(latest: string) {
    return worker.fetch(new Request("https://x/api/health"), bucketWithLatest(latest));
  }

  it("reports ok for artwork published today", async () => {
    at("23:59:00");
    const res = await health(TODAY);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: "ok", stale_days: 0 });
  });

  it("accepts yesterday's artwork before the 04:00 UTC run", async () => {
    at("03:00:00");
    const res = await health(YESTERDAY);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: "ok", stale_days: 1 });
  });

  it("still accepts yesterday's artwork while the 10:00 UTC retry can finish", async () => {
    at("11:59:59");
    const res = await health(YESTERDAY);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: "ok", stale_days: 1 });
  });

  // Both runs failed, or GitHub stopped scheduling them: the probe has to
  // page on the day of the miss, not after the following midnight.
  it("reports stale the same day once the retry window has passed", async () => {
    at("12:00:00");
    const res = await health(YESTERDAY);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ status: "stale", date: YESTERDAY, stale_days: 1 });
  });

  // The failure this endpoint exists for: the cron silently stopped running,
  // which produces no workflow run and therefore no ntfy notification.
  it("reports stale with a 503 once publishing falls behind", async () => {
    at("03:00:00");
    const res = await health("2026-11-05");
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ status: "stale", stale_days: 3 });
  });

  it("reports stale two days behind even before the morning run", async () => {
    at("03:00:00");
    const res = await health("2026-11-06");
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ status: "stale", stale_days: 2 });
  });

  it("reports unhealthy when nothing has been published", async () => {
    const res = await worker.fetch(
      new Request("https://x/api/health"),
      envWith({ get: async () => null, head: async () => null }),
    );
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ status: "unhealthy", error: "no artwork published" });
  });

  it("reports unhealthy when R2 is down", async () => {
    const res = await worker.fetch(
      new Request("https://x/api/health"),
      envWith({
        get: async () => {
          throw new Error("R2 is down");
        },
        head: async () => null,
      }),
    );
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ status: "unhealthy", error: "storage unavailable" });
  });

  it("is never cached", async () => {
    at("12:00:00");
    const res = await health(TODAY);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
  });

  it("returns no body on HEAD for healthy and unhealthy responses", async () => {
    at("12:00:00");
    const ok = await worker.fetch(
      new Request("https://x/api/health", { method: "HEAD" }),
      bucketWithLatest(TODAY),
    );
    expect(ok.status).toBe(200);
    expect(ok.body).toBeNull();
    expect(ok.headers.get("Content-Type")).toBe("application/json");
    expect(ok.headers.get("Cache-Control")).toBe("no-store");

    const missing = await worker.fetch(
      new Request("https://x/api/health", { method: "HEAD" }),
      envWith({ get: async () => null, head: async () => null }),
    );
    expect(missing.status).toBe(503);
    expect(missing.body).toBeNull();
  });

  it("rejects impossible calendar dates in latest.json instead of rolling them over", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-03-02T12:00:00Z"), toFake: ["Date"] });
    const res = await health("2026-02-30");
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ status: "stale", date: "2026-02-30", stale_days: null });
  });
});

describe("metadata signature route", () => {
  function envWith(objects: Record<string, unknown>) {
    return {
      BUCKET: {
        get: async (key: string) => objects[key] ?? null,
        head: async (key: string) =>
          objects[key] ? ({ httpEtag: '"sig-etag"' } as unknown as R2Object) : null,
        list: listDaysOf(() => Object.keys(objects)),
      } as unknown as R2Bucket,
      WEB_VITALS: { writeDataPoint() {} } as unknown as AnalyticsEngineDataset,
      WEB_ERRORS: { writeDataPoint() {} } as unknown as AnalyticsEngineDataset,
      ALLOWED_ORIGINS: "",
    };
  }

  // `gpg --detach-sign` writes binary, not ASCII armour, so these bytes are
  // deliberately not valid UTF-8: decoding them as text would break the signature.
  const SIG = new Uint8Array([0x88, 0x75, 0x04, 0x00, 0x16, 0xff, 0xfe, 0xc3, 0x28]);

  function sigObject() {
    return {
      httpEtag: '"sig-etag"',
      body: new ReadableStream({
        start(c) {
          c.enqueue(SIG);
          c.close();
        },
      }),
    };
  }

  // The pipeline could always upload metadata/<date>.json.sig, but no route
  // served it, so a signature could never be fetched and verified.
  it("serves the detached signature for a date", async () => {
    const env = envWith({ "metadata/2026/01/02.json.sig": sigObject() });
    const res = await worker.fetch(new Request("https://x/api/2026-01-02.json.sig"), env);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/pgp-signature");
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(SIG);
  });

  it("404s with CORS when a date has no signature", async () => {
    const env = envWith({ "metadata/2026/01/02.json": {} });
    const res = await worker.fetch(new Request("https://x/api/2026-01-02.json.sig"), env);
    expect(res.status).toBe(404);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(await res.json()).toEqual({ error: "No signature for 2026-01-02" });
  });

  it("does not shadow the plain metadata route", async () => {
    const env = envWith({ "metadata/2026/01/02.json.sig": sigObject() });
    const res = await worker.fetch(new Request("https://x/api/2026-01-02.json"), env);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "No metadata for 2026-01-02" });
  });

  it("supports conditional requests", async () => {
    const env = envWith({ "metadata/2026/01/02.json.sig": sigObject() });
    const res = await worker.fetch(
      new Request("https://x/api/2026-01-02.json.sig", {
        headers: { "If-None-Match": '"sig-etag"' },
      }),
      env,
    );
    expect(res.status).toBe(304);
  });
});

describe("archive index", () => {
  function envWithList(keys: string[], pageSize = 1000) {
    const calls: (string | undefined)[] = [];
    const bucket = {
      get: async () => null,
      head: async () => null,
      list: async (opts?: R2ListOptions) => {
        calls.push(opts?.cursor);
        const start = opts?.cursor ? parseInt(opts.cursor, 10) : 0;
        const slice = keys.slice(start, start + pageSize);
        const end = start + slice.length;
        return {
          objects: slice.map((key) => ({ key })),
          truncated: end < keys.length,
          cursor: String(end),
        } as unknown as R2Objects;
      },
    };
    return {
      env: {
        BUCKET: bucket as unknown as R2Bucket,
        WEB_VITALS: { writeDataPoint() {} } as unknown as AnalyticsEngineDataset,
        WEB_ERRORS: { writeDataPoint() {} } as unknown as AnalyticsEngineDataset,
        ALLOWED_ORIGINS: "",
      },
      calls,
    };
  }

  function metadataKeys(dates: string[]): string[] {
    return dates.map((d) => `metadata/${d.replace(/-/g, "/")}.json`);
  }

  const THREE_DAYS = ["2026-08-28", "2026-08-29", "2026-08-30"];

  it("lists published dates newest first", async () => {
    const { env } = envWithList(metadataKeys(THREE_DAYS));
    const res = await worker.fetch(new Request("https://x/api/archive"), env);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      dates: ["2026-08-30", "2026-08-29", "2026-08-28"],
      count: 3,
      total: 3,
      oldest: "2026-08-28",
    });
  });

  it("returns an empty index rather than a 404 when nothing is published", async () => {
    const { env } = envWithList([]);
    const res = await worker.fetch(new Request("https://x/api/archive"), env);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ dates: [], count: 0, total: 0 });
  });

  it("names the oldest day on every page, so a picker can be bounded in one request", async () => {
    const { env } = envWithList(metadataKeys(THREE_DAYS));
    const first = await worker.fetch(new Request("https://x/api/archive?limit=1"), env);
    const last = await worker.fetch(new Request("https://x/api/archive?limit=1&before=2026-08-29"), env);
    const empty = await worker.fetch(new Request("https://x/api/archive?before=2026-08-01"), env);

    expect(await first.json()).toMatchObject({ dates: ["2026-08-30"], oldest: "2026-08-28" });
    expect(await last.json()).toMatchObject({ dates: ["2026-08-28"], oldest: "2026-08-28" });
    // A page with no dates on it still says where the archive starts.
    expect(await empty.json()).toMatchObject({ dates: [], oldest: "2026-08-28" });
  });

  it("ignores detached signatures so signed days are not counted twice", async () => {
    const keys = [...metadataKeys(THREE_DAYS), "metadata/2026/08/30.json.sig"];
    const { env } = envWithList(keys);
    const res = await worker.fetch(new Request("https://x/api/archive"), env);

    expect(await res.json()).toMatchObject({ count: 3, total: 3 });
  });

  it("ignores metadata keys whose date is not a real calendar day", async () => {
    expect(dateFromMetadataKey("metadata/2026/02/30.json")).toBeNull();
    expect(dateFromMetadataKey("metadata/2026/13/45.json")).toBeNull();
    expect(dateFromMetadataKey("metadata/2024/02/29.json")).toBe("2024-02-29");

    const keys = [
      "metadata/2026/08/28.json",
      "metadata/2026/02/30.json",
      "metadata/2026/13/45.json",
    ];
    const bucket = {
      get: async (key: string) =>
        key === "metadata/2026/08/28.json"
          ? ({ json: async () => ({ published_date: "2026-08-28", title: "Valid" }) } as unknown as R2ObjectBody)
          : null,
      head: async (key: string) =>
        key === "metadata/2026/08/28.json"
          ? ({ httpEtag: '"etag-28"' } as unknown as R2Object)
          : null,
      list: async () =>
        ({
          objects: keys.map((key) => ({ key })),
          truncated: false,
        }) as unknown as R2Objects,
    };
    const env = {
      BUCKET: bucket as unknown as R2Bucket,
      WEB_VITALS: { writeDataPoint() {} } as unknown as AnalyticsEngineDataset,
      WEB_ERRORS: { writeDataPoint() {} } as unknown as AnalyticsEngineDataset,
      ALLOWED_ORIGINS: "",
    };

    const archive = await worker.fetch(new Request("https://x/api/archive"), env);
    expect(archive.status).toBe(200);
    expect(await archive.json()).toEqual({
      dates: ["2026-08-28"],
      count: 1,
      total: 1,
      oldest: "2026-08-28",
    });

    const page = await worker.fetch(new Request("https://x/"), env);
    expect(page.status).toBe(200);

    const feed = await worker.fetch(new Request("https://x/api/feed.atom"), env);
    expect(feed.status).toBe(200);
  });

  it("pages with ?limit and hands back a ?before link", async () => {
    const { env } = envWithList(metadataKeys(THREE_DAYS));
    const res = await worker.fetch(new Request("https://x/api/archive?limit=2"), env);

    expect(await res.json()).toEqual({
      dates: ["2026-08-30", "2026-08-29"],
      count: 2,
      total: 3,
      oldest: "2026-08-28",
      next: "/api/archive?limit=2&before=2026-08-29",
    });
  });

  it("omits the next link on the last page", async () => {
    const { env } = envWithList(metadataKeys(THREE_DAYS));
    const res = await worker.fetch(new Request("https://x/api/archive?before=2026-08-29"), env);
    const body = (await res.json()) as Record<string, unknown>;

    expect(body).toEqual({ dates: ["2026-08-28"], count: 1, total: 3, oldest: "2026-08-28" });
    expect(body).not.toHaveProperty("next");
  });

  it("follows R2 pagination to cover the whole prefix", async () => {
    const dates = Array.from({ length: 5 }, (_, i) => `2026-08-${String(i + 10)}`);
    const { env, calls } = envWithList(metadataKeys(dates), 2);
    const res = await worker.fetch(new Request("https://x/api/archive"), env);

    expect(await res.json()).toMatchObject({ total: 5, dates: [...dates].reverse(), oldest: dates[0] });
    expect(calls.length).toBe(3);
  });

  it("flags a listing that hit the round-trip cap rather than under-reporting", async () => {
    // One key per R2 page forces more round trips than the walk allows, which
    // is the shape of the failure: `total` counts what was seen, not what exists.
    const dates = Array.from({ length: 30 }, (_, i) => `2026-07-${String(i + 1).padStart(2, "0")}`);
    const { env } = envWithList(metadataKeys(dates), 1);
    const res = await worker.fetch(new Request("https://x/api/archive"), env);
    const body = (await res.json()) as Record<string, unknown>;

    expect(body.truncated).toBe(true);
    expect(body.total).toBe(25);
  });

  it("does not flag a complete listing", async () => {
    const { env } = envWithList(metadataKeys(THREE_DAYS));
    const body = (await (await worker.fetch(new Request("https://x/api/archive"), env)).json()) as Record<string, unknown>;

    expect(body).not.toHaveProperty("truncated");
  });

  it("rejects invalid paging parameters instead of silently correcting them", async () => {
    const { env } = envWithList(metadataKeys(THREE_DAYS));
    for (const query of ["?limit=abc", "?limit=0", "?limit=1001", "?before=yesterday"]) {
      const res = await worker.fetch(new Request(`https://x/api/archive${query}`), env);
      expect(res.status, query).toBe(400);
    }
  });

  it("answers HEAD with the same headers and no body", async () => {
    const { env } = envWithList(metadataKeys(THREE_DAYS));
    const res = await worker.fetch(
      new Request("https://x/api/archive", { method: "HEAD" }),
      env,
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/json");
    expect(await res.text()).toBe("");
  });

  it("caches on the same short TTL as /api/today, since it gains a date daily", async () => {
    const { env } = envWithList(metadataKeys(THREE_DAYS));
    const res = await worker.fetch(new Request("https://x/api/archive"), env);

    expect(res.headers.get("Cache-Control")).toBe(
      "public, max-age=300, s-maxage=3600, stale-while-revalidate=604800",
    );
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
  });
});
