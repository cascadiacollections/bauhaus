/**
 * The daily cron, end to end: `scheduled()` reads the day releases through
 * the real storage adapter and pushes to a small in-memory Git server that
 * decodes each pack, keeps the objects, and moves `main` only when the push
 * names the head it last saw. So a run's effect on the history repo — and
 * what a second run, a failed run or an overlapping run does to it — is
 * observed in the repo itself, not in a mock's call list.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import worker from "../src/index";
import type { HistoryEnv } from "../src/history";
import { DOWNLOAD_BASE, FakeCache, publish, REPO, type Day } from "./fuzz/github";

const REMOTE = "https://acct.artifacts.cloudflare.net/git/default/bauhaus-history.git";
const ZERO = "0".repeat(40);
const encoder = new TextEncoder();
const decoder = new TextDecoder();

const toHex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

async function inflate(bytes: Uint8Array): Promise<Uint8Array | null> {
  try {
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate"));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  } catch {
    return null;
  }
}

async function objectId(type: string, body: Uint8Array): Promise<string> {
  const header = encoder.encode(`${type} ${body.byteLength}\0`);
  const all = new Uint8Array(header.byteLength + body.byteLength);
  all.set(header);
  all.set(body, header.byteLength);
  return toHex(new Uint8Array(await crypto.subtle.digest("SHA-1", all)));
}

const TYPES: Record<number, string> = { 1: "commit", 2: "tree", 3: "blob" };

/**
 * A Git server for one repo. A pack does not record where each zlib stream
 * ends, so each object is the shortest slice that inflates to its stated
 * size; the packs here are a few hundred bytes.
 */
class GitServer {
  readonly objects = new Map<string, { type: string; body: Uint8Array }>();
  head: { hash: string; treeHash: string; message: string } | null = null;
  pushes = 0;
  /** Answer the next push with this instead of applying it. */
  failNext: Response | null = null;

  repo(): ArtifactsRepo {
    return {
      log: async () => (this.head ? [this.head] : []),
      readTree: async (hash: string) => this.readTree(hash),
      info: async () => ({ remote: REMOTE }),
      createToken: async () => ({ plaintext: "art_test_token" }),
      [Symbol.dispose]: () => {},
    } as unknown as ArtifactsRepo;
  }

  readTree(hash: string): ArtifactsTreeEntry[] | null {
    const tree = this.objects.get(hash);
    if (!tree || tree.type !== "tree") return null;
    const entries: ArtifactsTreeEntry[] = [];
    for (let i = 0; i < tree.body.length; ) {
      const nul = tree.body.indexOf(0, i);
      const [mode, name] = decoder.decode(tree.body.subarray(i, nul)).split(" ");
      entries.push({
        name,
        mode,
        hash: toHex(tree.body.subarray(nul + 1, nul + 21)),
        type: mode === "40000" ? "tree" : "blob",
      } as ArtifactsTreeEntry);
      i = nul + 21;
    }
    return entries;
  }

  /** path → text of every file at `main`. */
  files(treeHash = this.head?.treeHash, prefix = ""): Record<string, string> {
    const out: Record<string, string> = {};
    for (const e of (treeHash && this.readTree(treeHash)) || []) {
      if (e.type === "tree") Object.assign(out, this.files(e.hash, `${prefix}${e.name}/`));
      else out[`${prefix}${e.name}`] = decoder.decode(this.objects.get(e.hash)!.body);
    }
    return out;
  }

  private queue: Promise<unknown> = Promise.resolve();

  /** One push at a time, as a server's ref lock makes them. */
  receive(body: Uint8Array): Promise<Response> {
    const res = this.queue.then(() => this.apply(body));
    this.queue = res.catch(() => {});
    return res;
  }

  private async apply(body: Uint8Array): Promise<Response> {
    this.pushes++;
    if (this.failNext) {
      const res = this.failNext;
      this.failNext = null;
      return res;
    }
    const pkt = (s: string) => `${(s.length + 4).toString(16).padStart(4, "0")}${s}`;
    const len = parseInt(decoder.decode(body.subarray(0, 4)), 16);
    const [oldOid, newOid, ref] = decoder.decode(body.subarray(4, len)).split("\0")[0].split(" ");
    if (oldOid !== (this.head?.hash ?? ZERO)) {
      return new Response(`${pkt("unpack ok\n")}${pkt(`ng ${ref} fetch first\n`)}0000`);
    }

    const pack = body.subarray(len + 4);
    const count = new DataView(pack.buffer, pack.byteOffset).getUint32(8);
    let offset = 12;
    for (let n = 0; n < count; n++) {
      let byte = pack[offset++];
      const type = TYPES[(byte >> 4) & 7];
      let size = byte & 0x0f;
      for (let shift = 4; byte & 0x80; shift += 7) {
        byte = pack[offset++];
        size += (byte & 0x7f) * 2 ** shift;
      }
      let next = -1;
      for (let end = offset + 2; end <= pack.byteLength - 20 && next < 0; end++) {
        const data = await inflate(pack.subarray(offset, end));
        if (data && data.byteLength === size) {
          this.objects.set(await objectId(type, data), { type, body: data });
          next = end;
        }
      }
      if (next < 0) throw new Error(`could not decode pack object ${n}`);
      offset = next;
    }

    const commit = decoder.decode(this.objects.get(newOid)!.body);
    this.head = {
      hash: newOid,
      treeHash: commit.match(/^tree ([0-9a-f]{40})$/m)![1],
      message: commit.slice(commit.indexOf("\n\n") + 2).trimEnd(),
    };
    return new Response(`${pkt("unpack ok\n")}${pkt(`ok ${ref}\n`)}0000`);
  }
}

/** Serves the day releases in `files` and the Git server, recording release downloads. */
function serveAll(files: () => Map<string, Uint8Array>, git: GitServer, failures: Record<string, number> = {}) {
  const downloads: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === `${REMOTE}/git-receive-pack`) return git.receive(init!.body as Uint8Array);
      downloads.push(url);
      if (failures[url]) return new Response("upstream", { status: failures[url] });
      const body = files().get(url);
      return body ? new Response(body.slice()) : new Response("Not Found", { status: 404 });
    }),
  );
  return downloads;
}

/** A day release holding the three text objects history records, plus an image it must not. */
function textDay(date: string, dates: string[], { sig = true } = {}): Day {
  const assets: Record<string, string> = {
    "stylized.jpg": `jpeg ${date}`,
    "metadata.json": `{"date": "${date}", "title": "Art ${date}"}`,
    "manifest.json": `{"date": "${date}", "variants": []}`,
  };
  if (sig) assets["metadata.json.sig"] = `-----BEGIN PGP SIGNATURE----- ${date}`;
  return { date, assets, dates };
}

function expectedFiles(day: Day): Record<string, string> {
  const path = day.date.replaceAll("-", "/");
  const out: Record<string, string> = {
    [`${path}/metadata.json`]: day.assets["metadata.json"] as string,
    [`${path}/manifest.json`]: day.assets["manifest.json"] as string,
  };
  if (day.assets["metadata.json.sig"]) out[`${path}/metadata.json.sig`] = day.assets["metadata.json.sig"] as string;
  return out;
}

function env(git: GitServer, extra: Partial<HistoryEnv> = {}) {
  return {
    ASSETS_REPO: REPO,
    HISTORY: { get: async () => git.repo() } as unknown as Artifacts,
    HISTORY_REPO: "bauhaus-history",
    WEB_VITALS: {} as AnalyticsEngineDataset,
    WEB_ERRORS: {} as AnalyticsEngineDataset,
    ALLOWED_ORIGINS: "",
    ...extra,
  } as Parameters<typeof worker.scheduled>[1];
}

/** One cron invocation at `iso`; resolves or rejects as the invocation would. */
async function cron(git: GitServer, iso: string, extra: Partial<HistoryEnv> = {}): Promise<void> {
  // Each invocation gets a fresh colo cache: runs are a day apart, far past
  // the 60 s a cached 404 lives, and this keeps a run from seeing another's.
  vi.stubGlobal("caches", { default: new FakeCache() });
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p) } as unknown as ExecutionContext;
  const controller = { scheduledTime: Date.parse(iso), cron: "30 11 * * *", noRetry() {} } as ScheduledController;
  await worker.scheduled(controller, env(git, extra), ctx);
  await Promise.all(pending);
}

const D = "2026-11-08";
const PREV = "2026-11-07";
const NEXT = "2026-11-09";

let log: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  // The wall clock is days away from every scheduled time below: the run must
  // use the controller's time, which is what a delayed or replayed run gets.
  vi.useFakeTimers({ now: Date.parse("2026-11-20T03:00:00Z"), toFake: ["Date"] });
  log = vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("scheduled history run", () => {
  it("commits each published day's metadata, signature and manifest, and no images", async () => {
    const days = [textDay(PREV, [PREV], { sig: false }), textDay(D, [D, PREV])];
    const files = await publish(days);
    const git = new GitServer();
    serveAll(() => files, git);

    await cron(git, `${D}T11:30:00Z`);

    expect(git.files()).toEqual({ ...expectedFiles(days[0]), ...expectedFiles(days[1]) });
    expect(git.head?.message).toBe(`Record history through ${D}`);
    expect(log).toHaveBeenCalledWith(`history: committed ${git.head!.hash} (${PREV}, ${D})`);
  });

  it("does nothing on a second run the same day, without reading a release", async () => {
    const files = await publish([textDay(PREV, [PREV]), textDay(D, [D, PREV])]);
    const git = new GitServer();
    const downloads = serveAll(() => files, git);
    await cron(git, `${D}T11:30:00Z`);
    const head = git.head;
    const read = downloads.length;

    await cron(git, `${D}T11:30:00Z`);
    await cron(git, `${D}T23:59:59Z`);

    expect(git.head).toBe(head);
    expect(git.pushes).toBe(1);
    expect(downloads).toHaveLength(read);
    expect(log).toHaveBeenLastCalledWith("history: nothing new to record");
  });

  it("records a day published after its run on the next day's run", async () => {
    const days = [textDay(PREV, [PREV]), textDay(D, [D, PREV]), textDay(NEXT, [NEXT, D, PREV])];
    let published = await publish(days.slice(0, 1));
    const git = new GitServer();
    serveAll(() => published, git);

    // Generate Daily Art had not published D by 11:30.
    await cron(git, `${D}T11:30:00Z`);
    expect(git.head?.message).toBe(`Record history through ${PREV}`);

    published = await publish(days);
    await cron(git, `${NEXT}T11:30:00Z`);

    expect(git.head?.message).toBe(`Record history through ${NEXT}`);
    expect(git.files()).toEqual(Object.assign({}, ...days.map(expectedFiles)));
    expect(git.pushes).toBe(2);
  });

  it("fails the invocation when the push fails, and the next run commits the same days", async () => {
    const days = [textDay(PREV, [PREV]), textDay(D, [D, PREV])];
    const files = await publish(days);
    const git = new GitServer();
    serveAll(() => files, git);
    git.failNext = new Response("boom", { status: 500 });

    await expect(cron(git, `${D}T11:30:00Z`)).rejects.toThrow(/git-receive-pack failed: HTTP 500/);
    expect(git.head).toBeNull();

    await cron(git, `${D}T12:30:00Z`);
    expect(git.files()).toEqual({ ...expectedFiles(days[0]), ...expectedFiles(days[1]) });
    expect(git.head?.message).toBe(`Record history through ${D}`);
  });

  it("fails without pushing when GitHub is down, rather than recording a partial day", async () => {
    const files = await publish([textDay(PREV, [PREV]), textDay(D, [D, PREV])]);
    const git = new GitServer();
    serveAll(() => files, git, { [`${DOWNLOAD_BASE}/art-${D}/manifest.json`]: 503 });

    await expect(cron(git, `${D}T11:30:00Z`)).rejects.toThrow(/GitHub returned 503/);
    expect(git.pushes).toBe(0);
    expect(git.head).toBeNull();
  });

  it("lets only one of two overlapping runs move the branch", async () => {
    const days = [textDay(PREV, [PREV]), textDay(D, [D, PREV])];
    const files = await publish(days);
    const git = new GitServer();
    serveAll(() => files, git);

    const results = await Promise.allSettled([cron(git, `${D}T11:30:00Z`), cron(git, `${D}T11:30:00Z`)]);

    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(String((results.find((r) => r.status === "rejected") as PromiseRejectedResult).reason)).toMatch(
      /Push rejected: .*fetch first/,
    );
    expect(git.files()).toEqual({ ...expectedFiles(days[0]), ...expectedFiles(days[1]) });
    // A retry after the race finds everything recorded.
    await cron(git, `${D}T11:31:00Z`);
    expect(git.pushes).toBe(2);
  });

  it("adds to the existing history instead of replacing it", async () => {
    const days = [textDay(PREV, [PREV]), textDay(D, [D, PREV])];
    const files = await publish(days);
    const git = new GitServer();
    serveAll(() => files, git);
    await cron(git, `${PREV}T11:30:00Z`);
    const first = git.head!.hash;

    await cron(git, `${D}T11:30:00Z`);

    expect(git.files()).toEqual({ ...expectedFiles(days[0]), ...expectedFiles(days[1]) });
    expect(decoder.decode(git.objects.get(git.head!.hash)!.body)).toContain(`\nparent ${first}\n`);
  });

  it("looks back only HISTORY_DAYS days", async () => {
    const days = [textDay("2026-11-05", ["2026-11-05"]), textDay(D, [D, "2026-11-05"])];
    const files = await publish(days);
    const git = new GitServer();
    const downloads = serveAll(() => files, git);

    await cron(git, `${D}T11:30:00Z`, { HISTORY_DAYS: "2" });

    expect(git.files()).toEqual(expectedFiles(days[1]));
    expect(downloads.every((u) => u.includes(`/art-${PREV}/`) || u.includes(`/art-${D}/`))).toBe(true);
  });

  it("rejects a bad HISTORY_DAYS before touching storage or the repo", async () => {
    const git = new GitServer();
    const downloads = serveAll(() => new Map(), git);

    await expect(cron(git, `${D}T11:30:00Z`, { HISTORY_DAYS: "0" })).rejects.toThrow(/HISTORY_DAYS/);
    expect(downloads).toEqual([]);
    expect(git.pushes).toBe(0);
  });
});
