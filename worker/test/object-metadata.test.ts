/**
 * objects.json is downloaded from the release on every request, and its
 * `contentType` and `cacheControl` become response headers. The publisher
 * always writes strings, but the Worker must not trust that: a value of the
 * wrong type, or one carrying a line break or a control character, used to
 * reach `Headers` as is. Workers rejects such a value by throwing, so the
 * object answered 503 for as long as the release exists (a year in the
 * cache), and a number or an object was sent as a bogus Cache-Control. The
 * adapter now passes on only well-formed values and otherwise falls back to
 * what the route would use without metadata: its own Content-Type and the
 * publisher's immutable Cache-Control.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import worker from "../src/index";
import { GitHubReleasesBucket, objectHttpMetadata, objectSize } from "../src/storage";
import { DOWNLOAD_BASE, FakeCache, IMMUTABLE, publish, REPO, serve, type Day } from "./fuzz/github";

const D = "2026-11-08";
const PREV = "2026-11-07";

function env() {
  return {
    ASSETS_REPO: REPO,
    WEB_VITALS: { writeDataPoint() {} } as unknown as AnalyticsEngineDataset,
    WEB_ERRORS: { writeDataPoint() {} } as unknown as AnalyticsEngineDataset,
    ALLOWED_ORIGINS: "",
  };
}

function textDay(date: string, dates: string[]): Day {
  return {
    date,
    dates,
    assets: {
      "stylized.jpg": `jpeg ${date}`,
      "stylized.webp": `webp ${date}`,
      "metadata.json": JSON.stringify({ date, title: `Art ${date}` }),
      "metadata.json.sig": `sig ${date}`,
    },
  };
}

/** Publishes PREV and D, then overwrites `field` on every one of PREV's objects.json entries. */
async function publishWith(field: string, value: unknown) {
  const files = await publish([textDay(PREV, [PREV]), textDay(D, [D, PREV])]);
  const url = `${DOWNLOAD_BASE}/art-${PREV}/objects.json`;
  const objects = JSON.parse(new TextDecoder().decode(files.get(url))) as Record<string, Record<string, unknown>>;
  for (const entry of Object.values(objects)) entry[field] = value;
  files.set(url, new TextEncoder().encode(JSON.stringify(objects)));
  serve(files);
}

const req = (path: string, init: RequestInit = {}) => new Request(`https://bauhaus.example${path}`, init);

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse(`${D}T12:00:00Z`), toFake: ["Date"] });
  vi.stubGlobal("caches", { default: new FakeCache() });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const BAD_CACHE_CONTROL: unknown[] = [
  42,
  true,
  null,
  ["public"],
  { "max-age": 60 },
  "",
  "   ",
  "public, max-age=60\r\nSet-Cookie: session=stolen",
  "public\nX-Injected: 1",
  "public, max-age=60\u0000",
  "public, max-age=60\u007f",
  "max-age=60, é",
  "public,,",
  "max-age=\"unterminated",
  `public, ${"x".repeat(300)}`,
];

const BAD_CONTENT_TYPE: unknown[] = [
  42,
  null,
  { type: "image/webp" },
  ["image/webp"],
  "",
  "image",
  "image/webp\r\nSet-Cookie: session=stolen",
  "text/html\nX-Injected: 1",
  "image/webp\u0000",
  "imagé/webp",
  "image/ webp",
  `image/${"x".repeat(300)}`,
];

/** Every header of every route that reads PREV's objects, for one request each. */
async function routes() {
  const etag = (await worker.fetch(req(`/api/${PREV}.json`), env())).headers.get("ETag")!;
  return {
    image: await worker.fetch(req(`/api/${PREV}?format=webp`), env()),
    imageHead: await worker.fetch(req(`/api/${PREV}?format=webp`, { method: "HEAD" }), env()),
    json: await worker.fetch(req(`/api/${PREV}.json`), env()),
    jsonHead: await worker.fetch(req(`/api/${PREV}.json`, { method: "HEAD" }), env()),
    jsonNotModified: await worker.fetch(req(`/api/${PREV}.json`, { headers: { "If-None-Match": etag } }), env()),
    sig: await worker.fetch(req(`/api/${PREV}.json.sig`), env()),
  };
}

describe("objects.json metadata that would be unsafe as a header", () => {
  it.each(BAD_CACHE_CONTROL.map((v) => [JSON.stringify(v), v]))(
    "serves every route with the immutable Cache-Control when cacheControl is %s",
    async (_, value) => {
      await publishWith("cacheControl", value);
      const r = await routes();

      for (const [name, res] of Object.entries(r)) {
        expect(res.status, name).toBe(name === "jsonNotModified" ? 304 : 200);
        expect(res.headers.get("Cache-Control"), name).toBe(IMMUTABLE);
        expect(res.headers.has("Set-Cookie"), name).toBe(false);
        expect(res.headers.has("X-Injected"), name).toBe(false);
      }
      expect(await r.image.text()).toBe(`webp ${PREV}`);
      expect(await r.json.json()).toEqual({ date: PREV, title: `Art ${PREV}` });
    },
  );

  it.each(BAD_CONTENT_TYPE.map((v) => [JSON.stringify(v), v]))(
    "serves every route with its own Content-Type when contentType is %s",
    async (_, value) => {
      await publishWith("contentType", value);
      const r = await routes();

      expect(r.image.status).toBe(200);
      expect(r.image.headers.get("Content-Type")).toBe("image/webp");
      expect(r.imageHead.headers.get("Content-Type")).toBe("image/webp");
      expect(r.json.headers.get("Content-Type")).toBe("application/json");
      expect(r.sig.headers.get("Content-Type")).toBe("application/pgp-signature");
      for (const res of Object.values(r)) expect(res.headers.has("Set-Cookie")).toBe(false);
    },
  );

  it.each([["-1", -1], ["1.5", 1.5], ['"12"', "12"], ["null", null], ["1e300", 1e300], ["{}", {}]])(
    "still serves an object whose size is %s",
    async (_, value) => {
      await publishWith("size", value);
      const r = await routes();
      expect(r.image.status).toBe(200);
      expect(await r.image.text()).toBe(`webp ${PREV}`);
    },
  );

  it.each([["42", 42], ["{}", {}], ['{"toString": null}', { toString: null }], ["[]", []]])(
    "still serves an object whose uploaded is %s",
    async (_, value) => {
      await publishWith("uploaded", value);
      const r = await routes();
      expect(r.json.status).toBe(200);
      expect(r.jsonHead.status).toBe(200);
    },
  );
});

describe("the adapter's object metadata", () => {
  it("passes well-formed values through unchanged", async () => {
    await publishWith("cacheControl", 'public, max-age=60, no-transform, community="UCI"');
    const bucket = new GitHubReleasesBucket({ ASSETS_REPO: REPO });
    const head = await bucket.head(`metadata/${PREV.replaceAll("-", "/")}.json`);
    expect(head!.httpMetadata).toEqual({
      contentType: "application/json",
      cacheControl: 'public, max-age=60, no-transform, community="UCI"',
    });
    const res = await worker.fetch(req(`/api/${PREV}.json`), env());
    expect(res.headers.get("Cache-Control")).toBe('public, max-age=60, no-transform, community="UCI"');
  });

  it("drops a malformed value, so writeHttpMetadata sets nothing for it", async () => {
    await publishWith("contentType", "text/html\r\nX-Injected: 1");
    const bucket = new GitHubReleasesBucket({ ASSETS_REPO: REPO });
    const head = await bucket.head(`metadata/${PREV.replaceAll("-", "/")}.json`);
    expect(head!.httpMetadata).toEqual({ contentType: undefined, cacheControl: IMMUTABLE });
    const headers = new Headers();
    head!.writeHttpMetadata(headers);
    expect([...headers]).toEqual([["cache-control", IMMUTABLE]]);
  });

  it("reports the downloaded length for a malformed size, and 0 when only objects.json was read", async () => {
    await publishWith("size", "12");
    // GitHub's asset CDN sends a Content-Length; the fake does not.
    const served = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const res = await served(input);
      const body = await res.arrayBuffer();
      return new Response(body, { status: res.status, headers: { "Content-Length": String(body.byteLength) } });
    });
    const bucket = new GitHubReleasesBucket({ ASSETS_REPO: REPO });
    const key = `stylized/${PREV.replaceAll("-", "/")}.webp`;
    expect((await bucket.head(key))!.size).toBe(0);
    expect((await bucket.get(key))!.size).toBe(`webp ${PREV}`.length);
  });

  it("accepts media types with parameters and every token character", () => {
    for (const contentType of ["image/jpeg", "application/json; charset=utf-8", "application/vnd.api+json", "a/b; q=\"x y\""]) {
      expect(objectHttpMetadata({ contentType }).contentType).toBe(contentType);
    }
  });

  it("accepts only non-negative safe integers as a size", () => {
    expect(objectSize(0)).toBe(0);
    expect(objectSize(5_000_000)).toBe(5_000_000);
    for (const bad of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity, "5", null, undefined, {}]) {
      expect(objectSize(bad)).toBeNull();
    }
  });
});
