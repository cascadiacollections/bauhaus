/**
 * Objects that have a body stream but no arrayBuffer().
 *
 * A BUCKET override only has to give the routes a body; the image route's
 * EXIF strip and the history cron both need the whole object, and read it
 * through objectBytes, which falls back to draining the stream. The history
 * cron used to call arrayBuffer() directly and threw on such an object.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

import { recordHistory, type HistoryEnv } from "../src/history";
import worker from "../src/index";
import { stripJpegMetadata } from "../src/jpeg";
import { GitHubReleasesBucket, objectBytes } from "../src/storage";
import { fc, runs } from "./fuzz/config";
import { publish, REPO } from "./fuzz/github";
import { JPEG_SEEDS } from "./fuzz/jpeg-seeds";
import { listDaysOf } from "./archive-list";

const DATE = "2026-11-08";

/** A stream that delivers `bytes` in pieces of the given sizes (cycled), with empty chunks between. */
function chunked(bytes: Uint8Array, sizes: number[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      let offset = 0;
      for (let i = 0; offset < bytes.byteLength; i++) {
        const size = sizes.length ? sizes[i % sizes.length] : bytes.byteLength;
        controller.enqueue(new Uint8Array(0));
        controller.enqueue(bytes.slice(offset, offset + Math.max(1, size)));
        offset += Math.max(1, size);
      }
      controller.close();
    },
  });
}

/** An R2ObjectBody with only the fields a minimal bucket gives: no arrayBuffer, json or text. */
function streamOnly(body: ReadableStream<Uint8Array>, key = "k"): R2ObjectBody {
  return { key, httpEtag: '"base"', httpMetadata: { contentType: "image/jpeg" }, body } as unknown as R2ObjectBody;
}

const env = (objects: Record<string, () => R2ObjectBody>) => ({
  BUCKET: {
    get: vi.fn(async (key: string) => objects[key]?.() ?? null),
    head: vi.fn(async (key: string) => (objects[key] ? { key, httpEtag: '"base"', httpMetadata: {} } : null)),
    list: listDaysOf(() => Object.keys(objects)),
  } as unknown as R2Bucket,
  WEB_VITALS: {} as AnalyticsEngineDataset,
  WEB_ERRORS: {} as AnalyticsEngineDataset,
  ALLOWED_ORIGINS: "",
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("objectBytes", () => {
  it("prefers arrayBuffer() and does not touch the stream", async () => {
    const obj = {
      arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
      get body(): ReadableStream {
        throw new Error("body read");
      },
    } as unknown as R2ObjectBody;
    expect(await objectBytes(obj)).toEqual(new Uint8Array([1, 2, 3]));
  });

  it("drains a stream of any chunking into the same bytes", async () => {
    await fc.assert(
      fc.asyncProperty(fc.uint8Array({ maxLength: 300 }), fc.array(fc.integer({ min: 1, max: 64 }), { maxLength: 6 }), async (bytes, sizes) => {
        expect(await objectBytes(streamOnly(chunked(bytes, sizes)))).toEqual(bytes);
      }),
      runs(1),
    );
  });

  it("propagates a stream that fails part-way", async () => {
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array([0xff, 0xd8]));
        c.error(new TypeError("terminated"));
      },
    });
    await expect(objectBytes(streamOnly(body))).rejects.toThrow("terminated");
  });
});

describe("?strip=true over a stream-only bucket", () => {
  const seeds = [...JPEG_SEEDS.values()];

  it("strips exactly what it would from arrayBuffer(), however the body is chunked", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...seeds),
        fc.array(fc.integer({ min: 1, max: 40 }), { maxLength: 5 }),
        async (jpeg, sizes) => {
          const res = await worker.fetch(
            new Request(`https://bauhaus.example/api/${DATE}/original?strip=true`),
            env({ [`originals/${DATE.replaceAll("-", "/")}.jpg`]: () => streamOnly(chunked(jpeg, sizes)) }),
          );
          expect(res.status).toBe(200);
          expect(res.headers.get("ETag")).toBe('"strip-base"');
          expect(new Uint8Array(await res.arrayBuffer())).toEqual(stripJpegMetadata(jpeg));
        },
      ),
      runs(0.5),
    );
  });

  it("answers 503 when the stream fails part-way", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const broken = () =>
      streamOnly(
        new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(new Uint8Array([0xff, 0xd8]));
            c.error(new TypeError("terminated"));
          },
        }),
      );
    const res = await worker.fetch(
      new Request(`https://bauhaus.example/api/${DATE}?strip=true`),
      env({ [`stylized/${DATE.replaceAll("-", "/")}.jpg`]: broken }),
    );
    expect(res.status).toBe(503);
  });
});

describe("history over a stream-only bucket", () => {
  it("commits the same bytes as from arrayBuffer()", async () => {
    vi.useFakeTimers({ now: Date.parse(`${DATE}T11:30:00Z`), toFake: ["Date"] });
    const key = `metadata/${DATE.replaceAll("-", "/")}.json`;
    const metadata = new TextEncoder().encode('{"title": "Water Lilies"}');
    const pkt = (s: string) => `${(s.length + 4).toString(16).padStart(4, "0")}${s}`;
    const push = vi.fn(async (_url: string, _init: RequestInit) => new Response(`${pkt("unpack ok\n")}${pkt("ok refs/heads/main\n")}0000`));
    vi.stubGlobal("fetch", push);
    const repo = {
      log: async () => [],
      readTree: async () => null,
      info: async () => ({ remote: "https://acct.artifacts.cloudflare.net/git/default/bauhaus-history.git" }),
      createToken: async () => ({ plaintext: "token" }),
      [Symbol.dispose]: () => {},
    };
    const historyEnv = { HISTORY: { get: async () => repo }, HISTORY_REPO: "bauhaus-history", HISTORY_DAYS: "1" } as unknown as HistoryEnv;
    const run = (obj: () => R2ObjectBody) =>
      recordHistory(historyEnv, new Date(), { get: async (k: string) => (k === key ? obj() : null) } as unknown as R2Bucket);

    const viaBuffer = await run(() => ({ arrayBuffer: async () => metadata.slice().buffer }) as unknown as R2ObjectBody);
    const viaStream = await run(() => streamOnly(chunked(metadata, [3])));

    expect(viaStream.dates).toEqual([DATE]);
    // Same files, author, time and parent: the commit ids match only if the bytes do.
    expect(viaStream.commit).toBe(viaBuffer.commit);
    expect(push).toHaveBeenCalledTimes(2);
  });
});

describe("a zero-byte release asset", () => {
  it("reads as an empty object through the body and every reader", async () => {
    const files = await publish([{ date: DATE, assets: { "metadata.json.sig": "" }, dates: [DATE] }]);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const body = files.get(String(input));
        if (body === undefined) return new Response("Not Found", { status: 404 });
        // GitHub's CDN answers an empty asset with no body at all.
        return new Response(body.byteLength ? body.slice() : null);
      }),
    );
    const bucket = new GitHubReleasesBucket({ ASSETS_REPO: REPO });
    const get = () => bucket.get(`metadata/${DATE.replaceAll("-", "/")}.json.sig`) as Promise<R2ObjectBody>;

    expect(await objectBytes(streamOnly((await get()).body))).toEqual(new Uint8Array());
    expect(await (await get()).bytes()).toEqual(new Uint8Array());
    expect(await (await get()).text()).toBe("");
    expect((await (await get()).blob()).size).toBe(0);
    const obj = await get();
    expect(obj.size).toBe(0);
    expect(obj.bodyUsed).toBe(false);
    // The etag is the asset's sha256, which R2 also reports as a checksum.
    expect(obj.checksums.toJSON()).toEqual({ sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855" });
  });
});
