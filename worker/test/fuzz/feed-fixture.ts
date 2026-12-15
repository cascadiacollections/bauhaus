/**
 * The feed over two published days, the newer one's metadata.json chosen by
 * the test: shared by the example tests (test/feed-metadata.test.ts) and the
 * properties (test/fuzz/feed-metadata.test.ts).
 */

import { expect } from "vitest";

import worker from "../../src/index";
import { publish, REPO, serve } from "./github";
import { parseHtmlFragment, parseXml, type Element } from "./markup";

export const FEED_DAYS = { D: "2026-11-08", PREV: "2026-11-07", ORIGIN: "https://bauhaus.example" } as const;
const { D, PREV, ORIGIN } = FEED_DAYS;

/** The only elements the entry template writes. */
export const CONTENT_ELEMENTS = new Set(["figure", "img", "figcaption", "cite", "a", "p"]);

export const env = () => ({
  ASSETS_REPO: REPO,
  WEB_VITALS: {} as AnalyticsEngineDataset,
  WEB_ERRORS: {} as AnalyticsEngineDataset,
  ALLOWED_ORIGINS: "",
});

export const children = (parent: Element, name: string) => parent.children.filter((c) => c.name === name);
export const text = (parent: Element, name: string) => children(parent, name)[0]?.text;

/** GET /api/feed.atom with PREV well formed and D's metadata.json as `metadata`. */
export async function feedWith(metadata: string | Uint8Array): Promise<Response> {
  serve(
    await publish([
      { date: PREV, assets: { "metadata.json": JSON.stringify({ title: "Haystacks", artist: "Monet" }) }, dates: [PREV] },
      { date: D, assets: { "metadata.json": metadata }, dates: [D, PREV] },
    ]),
  );
  return worker.fetch(new Request(`${ORIGIN}/api/feed.atom`), env());
}

/** The feed's entries by id; every entry's HTML body must parse with only the template's elements. */
export async function entries(res: Response): Promise<Map<string, Element>> {
  expect(res.status).toBe(200);
  const feed = parseXml(await res.text());
  const out = new Map<string, Element>();
  for (const entry of children(feed, "entry")) {
    parseHtmlFragment(text(entry, "content"), CONTENT_ELEMENTS);
    out.set(text(entry, "id"), entry);
  }
  return out;
}
