/**
 * An in-memory GitHub Releases for the fuzz tests: the publisher's layout
 * (see src/storage.ts) served to the Worker's real storage adapter through a
 * stubbed fetch, so requests run the production path end to end.
 */

import { vi } from "vitest";

export const REPO = "cascadiacollections/bauhaus";
export const DOWNLOAD_BASE = `https://github.com/${REPO}/releases/download`;
export const IMMUTABLE = "public, max-age=31536000, s-maxage=31536000, immutable";

/** The only upstream URLs the Worker may ever request: one asset of one day release of REPO. */
export const UPSTREAM_URL = new RegExp(
  `^https://github\\.com/${REPO}/releases/download/art-\\d{4}-\\d{2}-\\d{2}/[A-Za-z0-9_][A-Za-z0-9_.-]*$`,
);

const encoder = new TextEncoder();

const CONTENT_TYPES: Record<string, string> = {
  jpg: "image/jpeg",
  avif: "image/avif",
  webp: "image/webp",
  json: "application/json",
  sig: "application/pgp-signature",
};

export type Bytes = Uint8Array | string;

function toBytes(body: Bytes): Uint8Array {
  return typeof body === "string" ? encoder.encode(body) : body;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** One day release: asset name → body, for the assets objects.json should list. */
export interface Day {
  date: string;
  assets: Record<string, Bytes>;
  /** Every published date up to this one; omitted, the release has no dates.json. */
  dates?: string[];
}

/** Old R2 key for an asset of a day, e.g. stylized.avif → stylized/2026/11/08.avif. */
function keyFor(date: string, asset: string): string {
  const path = date.replaceAll("-", "/");
  const [stem, ...ext] = asset.split(".");
  const prefix = { original: "originals", stylized: "stylized", metadata: "metadata", manifest: "manifests" }[stem];
  return `${prefix}/${path}.${ext.join(".")}`;
}

/** Download URL → body for every asset, objects.json and dates.json of `days`. */
export async function publish(days: Day[]): Promise<Map<string, Uint8Array>> {
  const files = new Map<string, Uint8Array>();
  for (const { date, assets, dates } of days) {
    const base = `${DOWNLOAD_BASE}/art-${date}`;
    const objects: Record<string, unknown> = {};
    for (const [asset, body] of Object.entries(assets)) {
      const bytes = toBytes(body);
      files.set(`${base}/${asset}`, bytes);
      objects[keyFor(date, asset)] = {
        asset,
        etag: await sha256Hex(bytes),
        size: bytes.byteLength,
        contentType: CONTENT_TYPES[asset.split(".").pop()!],
        cacheControl: IMMUTABLE,
        uploaded: `${date}T04:05:06Z`,
      };
    }
    files.set(`${base}/objects.json`, encoder.encode(JSON.stringify(objects)));
    if (dates) files.set(`${base}/dates.json`, encoder.encode(JSON.stringify({ dates })));
  }
  return files;
}

/** Replaces global fetch with one that serves `files` (404 otherwise) and records every URL asked for. */
export function serve(files: Map<string, Bytes>): { requested: string[] } {
  const requested: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      requested.push(url);
      const body = files.get(url);
      if (body === undefined) return new Response("Not Found", { status: 404 });
      return new Response(toBytes(body).slice(), { headers: { "Content-Type": "application/octet-stream" } });
    }),
  );
  return { requested };
}

/** A caches.default that keeps what it is given until the test ends. */
export class FakeCache {
  private readonly entries = new Map<string, Response>();

  async match(request: RequestInfo | URL): Promise<Response | undefined> {
    return this.entries.get(String(request))?.clone();
  }

  async put(request: RequestInfo | URL, response: Response): Promise<void> {
    this.entries.set(String(request), new Response(await response.arrayBuffer(), response));
  }
}

/** Collects waitUntil promises so a test can let cache writes finish. */
export function makeCtx() {
  const pending: Promise<unknown>[] = [];
  return {
    ctx: { waitUntil: (p: Promise<unknown>) => void pending.push(p) } as unknown as ExecutionContext,
    flush: () => Promise.all(pending),
  };
}
