/**
 * The feed over metadata that came back partial or malformed.
 *
 * A day's metadata.json is written once from museum and photo API records and
 * never rewritten, and the feed covers the newest 30 days. So one day with a
 * field of the wrong type, or a file that does not parse, used to fail every
 * feed request (a 503) until that day aged out a month later. The feed now
 * renders such a day with whatever it can use, and a read that fails part-way
 * still fails the request, because the feed's ETag would otherwise pin the
 * detail-less entry in readers.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import worker from "../src/index";
import { entries, env, FEED_DAYS, feedWith, text } from "./fuzz/feed-fixture";
import { DOWNLOAD_BASE, FakeCache, publish } from "./fuzz/github";

const { D, PREV, ORIGIN } = FEED_DAYS;

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse(`${D}T12:00:00Z`), toFake: ["Date"] });
  vi.stubGlobal("caches", { default: new FakeCache() });
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("feed over malformed metadata", () => {
  it.each([
    ["a number title", { title: 1889, artist: "Monet" }, "1889 — Monet"],
    ["a list of artists", { title: "Water Lilies", artist: ["Monet", "Studio"] }, "Water Lilies"],
    ["an object title", { title: { en: "Water Lilies" }, artist: "Monet" }, "Monet"],
    ["a boolean source", { title: "Water Lilies", source: true }, "Water Lilies"],
    ["variants as an object", { title: "Water Lilies", variants: { type: "stylized", width: 1, height: 1 } }, "Water Lilies"],
    ["a null variant", { title: "Water Lilies", variants: [null, 3, { type: "stylized", width: 640, height: 480 }] }, "Water Lilies"],
    ["a number link", { title: "Water Lilies", source_url: 5, license_url: ["https://x.example"] }, "Water Lilies"],
    // Found by fuzzing: Date.parse converts its argument, and this object cannot be converted.
    ["an unconvertible generated_at", { title: "Water Lilies", generated_at: { toString: null } }, "Water Lilies"],
    ["every field null", { title: null, artist: null, source: null, variants: null, generated_at: null }, `Bauhaus for ${D}`],
  ])("renders a day with %s", async (_name, metadata, title) => {
    const byId = await entries(await feedWith(JSON.stringify(metadata)));

    expect(text(byId.get(`${ORIGIN}/api/${D}`)!, "title")).toBe(title);
    expect(text(byId.get(`${ORIGIN}/api/${PREV}`)!, "title")).toBe("Haystacks — Monet");
  });

  it("keeps the size of the stylized variant it can read", async () => {
    const res = await feedWith(JSON.stringify({ variants: [null, { type: "stylized", width: 640, height: 480 }] }));
    const content = text((await entries(res)).get(`${ORIGIN}/api/${D}`)!, "content");
    expect(content).toContain('width="640" height="480"');
  });

  it.each([[0, 480], [640, -1]])("omits image dimensions when the size is %i by %i", async (width, height) => {
    const res = await feedWith(JSON.stringify({ variants: [{ type: "stylized", width, height }] }));
    const content = text((await entries(res)).get(`${ORIGIN}/api/${D}`)!, "content");
    expect(content).toContain("<img ");
    expect(content).not.toContain(' width="');
    expect(content).not.toContain(' height="');
  });

  it.each([
    ["truncated JSON", '{"title": "Water Li'],
    ["an empty file", ""],
    ["JSON null", "null"],
    ["a JSON list", '[{"title": "Water Lilies"}]'],
    ["a JSON string", '"Water Lilies"'],
    ["bytes that are not UTF-8", new Uint8Array([0xff, 0xfe, 0x00, 0x7b])],
  ])("keeps a day whose metadata is %s, with no details", async (_name, metadata) => {
    const byId = await entries(await feedWith(metadata));

    expect([...byId.keys()]).toEqual([`${ORIGIN}/api/${D}`, `${ORIGIN}/api/${PREV}`]);
    const entry = byId.get(`${ORIGIN}/api/${D}`)!;
    expect(text(entry, "title")).toBe(`Bauhaus for ${D}`);
    expect(text(entry, "published")).toBe(`${D}T00:00:00Z`);
    expect(console.error).toHaveBeenCalledWith(`metadata for ${D} is not a JSON object`);
  });

  it("still fails the request when the metadata download breaks part-way", async () => {
    const files = await publish([
      { date: PREV, assets: { "metadata.json": "{}" }, dates: [PREV] },
      { date: D, assets: { "metadata.json": '{"title": "Water Lilies"}' }, dates: [D, PREV] },
    ]);
    const broken = `${DOWNLOAD_BASE}/art-${D}/metadata.json`;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === broken) {
          return new Response(
            new ReadableStream({
              start(c) {
                c.enqueue(new TextEncoder().encode('{"title": "Wat'));
                c.error(new TypeError("terminated"));
              },
            }),
          );
        }
        const body = files.get(url);
        return body ? new Response(body.slice()) : new Response("Not Found", { status: 404 });
      }),
    );

    const res = await worker.fetch(new Request(`${ORIGIN}/api/feed.atom`), env());

    expect(res.status).toBe(503);
  });

  it("serves the metadata endpoint unchanged, however malformed", async () => {
    await feedWith('{"title": 1889');
    const res = await worker.fetch(new Request(`${ORIGIN}/api/${D}.json`), env());
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('{"title": 1889');
  });
});
