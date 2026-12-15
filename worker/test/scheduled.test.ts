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
import { GitServer, REMOTE } from "./fuzz/git-server";
import { DOWNLOAD_BASE, FakeCache, publish, REPO, type Day } from "./fuzz/github";

const decoder = new TextDecoder();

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

  it("records a day published after a later day was already recorded", async () => {
    const days = [textDay(PREV, [PREV]), textDay(D, [D, PREV]), textDay(NEXT, [NEXT, D, PREV])];
    // D's generation failed; NEXT published on time and was recorded first.
    let published = await publish([days[0], days[2]]);
    const git = new GitServer();
    const downloads = serveAll(() => published, git);
    await cron(git, `${NEXT}T11:30:00Z`);
    expect(git.head?.message).toBe(`Record history through ${NEXT}\n\nPending: ${D}`);

    // D is re-run and published later that day.
    published = await publish(days);
    const before = downloads.length;
    await cron(git, `${NEXT}T23:00:00Z`);

    expect(git.files()).toEqual(Object.assign({}, ...days.map(expectedFiles)));
    expect(git.head?.message).toBe(`Record history through ${NEXT}`);
    expect(log).toHaveBeenLastCalledWith(`history: committed ${git.head!.hash} (${D})`);
    // Only D was read: its objects.json and its three text objects.
    expect(downloads.slice(before).every((u) => u.includes(`/art-${D}/`))).toBe(true);

    // And from then on it is settled: no reads, no pushes.
    const settled = downloads.length;
    await cron(git, `${NEXT}T23:30:00Z`);
    expect(downloads).toHaveLength(settled);
    expect(git.pushes).toBe(2);
  });

  it("looks for a missing day once per run, and stops when it leaves the window", async () => {
    const days = [textDay(PREV, [PREV]), textDay(NEXT, [NEXT, PREV])];
    const files = await publish(days);
    const git = new GitServer();
    const downloads = serveAll(() => files, git);
    await cron(git, `${NEXT}T11:30:00Z`, { HISTORY_DAYS: "3" });
    const head = git.head;

    // Another run the same day probes D (one 404) and commits nothing.
    let before = downloads.length;
    await cron(git, `${NEXT}T12:30:00Z`, { HISTORY_DAYS: "3" });
    expect(downloads.slice(before)).toEqual([`${DOWNLOAD_BASE}/art-${D}/objects.json`]);
    expect(git.head).toBe(head);

    // Two days on, D is outside a three-day window: nothing of it is read.
    before = downloads.length;
    await cron(git, "2026-11-11T11:30:00Z", { HISTORY_DAYS: "3" });
    expect(downloads.slice(before).some((u) => u.includes(`/art-${D}/`))).toBe(false);
    expect(git.pushes).toBe(1);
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
