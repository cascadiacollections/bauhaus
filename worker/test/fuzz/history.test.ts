/**
 * Fuzzing the daily history job's date arithmetic and its run as a whole.
 *
 * The inputs are the clock, a deployment variable, the previous commit's
 * message and whatever storage holds. The run must record exactly the
 * published days it has not recorded yet, read nothing outside its window,
 * and do nothing at all when there is nothing new.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  datesToRecord,
  historyDays,
  historyMessage,
  historyPaths,
  pendingDates,
  recordedThrough,
  recordHistory,
  type HistoryEnv,
} from "../../src/history";
import { isCalendarDate, locateKey } from "../../src/storage";
import { fc, FUZZ_TIMEOUT, runs } from "./config";
import { GitServer } from "./git-server";

const DAY_MS = 86_400_000;

afterEach(() => {
  vi.unstubAllGlobals();
});

const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** Any instant between 1990 and 2100, to the millisecond. */
const instant = fc.integer({ min: Date.UTC(1990, 0, 1), max: Date.UTC(2100, 0, 1) }).map((ms) => new Date(ms));

/** The date a previous run recorded through: around `now`, far from it, or absent. */
const recordedDate = (now: Date) =>
  fc.oneof(
    fc.constant<string | null>(null),
    fc.integer({ min: -45, max: 3 }).map((offset) => isoDay(now.getTime() + offset * DAY_MS)),
    fc.constantFrom("0000-01-01", "9999-12-31"),
  );

describe("fuzz: history helpers", () => {
  it("datesToRecord is the run of days after `after`, ending today, at most `days` long", async () => {
    await fc.assert(
      fc.property(
        instant.chain((now) => fc.tuple(fc.constant(now), recordedDate(now))),
        fc.integer({ min: 1, max: 40 }),
        ([now, after], days) => {
          const dates = datesToRecord(now, after, days);
          const today = isoDay(now.getTime());

          const expected: string[] = [];
          for (let back = days - 1; back >= 0; back--) {
            const day = isoDay(Date.parse(`${today}T00:00:00Z`) - back * DAY_MS);
            if (after === null || day > after) expected.push(day);
          }
          expect(dates).toEqual(expected);
          for (const day of dates) expect(isCalendarDate(day)).toBe(true);
          if (dates.length > 0) expect(dates.at(-1)).toBe(today);
        },
      ),
    );
  });

  it("recordedThrough reads back the date a commit message was written with, and nothing else", async () => {
    await fc.assert(
      fc.property(instant, fc.string({ maxLength: 20 }), (when, extra) => {
        const day = isoDay(when.getTime());
        expect(recordedThrough(`Record history through ${day}`)).toBe(day);
        expect(recordedThrough(`Record history through ${day}\n${extra}`)).toBe(day);
        const other = recordedThrough(extra);
        if (other !== null) expect(extra.startsWith(`Record history through ${other}`)).toBe(true);
      }),
    );
    expect(recordedThrough(undefined)).toBeNull();
  });

  it("historyMessage round-trips through recordedThrough and pendingDates", async () => {
    await fc.assert(
      fc.property(instant, fc.array(instant, { maxLength: 5 }), fc.string({ maxLength: 30 }), (when, others, noise) => {
        const through = isoDay(when.getTime());
        const pending = others.map((d) => isoDay(d.getTime()));
        const message = historyMessage(through, pending);
        expect(recordedThrough(message)).toBe(through);
        expect(pendingDates(message)).toEqual(pending);
        // Text that is not a well-formed Pending line yields no dates, and never throws.
        for (const d of pendingDates(noise)) expect(d).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        if (!/^Pending:/m.test(noise)) expect(pendingDates(noise)).toEqual([]);
      }),
    );
    expect(pendingDates(undefined)).toEqual([]);
  });

  it("historyDays is a positive integer or a described error", async () => {
    await fc.assert(
      fc.property(
        fc.option(fc.oneof(fc.constantFrom("7", "1", "0", "-1", "1.5", "", " ", "abc", "7 days", "0x10", "1e2", "Infinity", "NaN"), fc.string({ maxLength: 6 })), { nil: undefined }),
        (value) => {
          const env = { HISTORY_DAYS: value } as HistoryEnv;
          let days: number;
          try {
            days = historyDays(env);
          } catch (error) {
            expect((error as Error).message).toMatch(/^HISTORY_DAYS must be a positive integer/);
            return;
          }
          expect(Number.isInteger(days) && days >= 1).toBe(true);
        },
      ),
    );
  });

  it("historyPaths names objects storage can serve and paths a commit accepts", async () => {
    await fc.assert(
      fc.property(instant, (when) => {
        const day = isoDay(when.getTime());
        const paths = historyPaths(day);
        expect(new Set(paths.map(([, repoPath]) => repoPath)).size).toBe(paths.length);
        for (const [key, repoPath] of paths) {
          expect(locateKey(key)).toEqual({ kind: "day", date: day, tag: `art-${day}` });
          expect(repoPath.startsWith(`${day.replaceAll("-", "/")}/`)).toBe(true);
          expect(repoPath.split("/").some((p) => ["", ".", "..", ".git"].includes(p))).toBe(false);
        }
      }),
    );
  });
});

describe("fuzz: recordHistory", () => {
  const pkt = (s: string) => `${(s.length + 4).toString(16).padStart(4, "0")}${s}`;

  it("commits exactly the published days it has not recorded, and reads only inside its window", { timeout: FUZZ_TIMEOUT }, async () => {
    const scenario = instant.chain((now) =>
      fc.record({
        now: fc.constant(now),
        days: fc.integer({ min: 1, max: 10 }),
        recorded: recordedDate(now),
        // Days the previous commit listed as not yet published.
        pending: fc.uniqueArray(fc.integer({ min: 1, max: 12 }), { maxLength: 4 }).map((backs) =>
          backs.map((back) => isoDay(now.getTime() - back * DAY_MS)).sort(),
        ),
        headMessage: fc.constantFrom<"recorded" | "other" | "empty">("recorded", "recorded", "other", "empty"),
        // Which of the last 14 days are published, and with which of their three objects.
        published: fc.array(fc.tuple(fc.integer({ min: 0, max: 13 }), fc.subarray([0, 1, 2], { minLength: 1 })), { maxLength: 8 }),
      }),
    );

    await fc.assert(
      fc.asyncProperty(scenario, async ({ now, days, recorded, pending, headMessage, published }) => {
        const objects = new Map<string, string>();
        for (const [back, which] of published) {
          const day = isoDay(now.getTime() - back * DAY_MS);
          for (const index of which) objects.set(historyPaths(day)[index][0], `${day}#${index}`);
        }
        const reads: string[] = [];
        const bucket = {
          get: async (key: string) => {
            reads.push(key);
            const body = objects.get(key);
            return body === undefined ? null : { arrayBuffer: async () => new TextEncoder().encode(body).buffer };
          },
        } as unknown as R2Bucket;

        const message =
          headMessage === "recorded" && recorded !== null ? historyMessage(recorded, pending) : "Initial commit";
        const head = headMessage === "empty" ? null : { hash: "a".repeat(40), treeHash: "b".repeat(40), message };
        const after = head ? recordedThrough(head.message) : null;
        const repo = {
          log: async () => (head ? [head] : []),
          readTree: async () => null,
          info: async () => ({ remote: "https://acct.artifacts.cloudflare.net/git/default/bauhaus-history.git" }),
          createToken: async () => ({ plaintext: "token" }),
          [Symbol.dispose]: () => {},
        };
        const push = vi.fn(async () => new Response(`${pkt("unpack ok\n")}${pkt("ok refs/heads/main\n")}0000`));
        vi.stubGlobal("fetch", push);
        const env = {
          HISTORY: { get: async () => repo } as unknown as Artifacts,
          HISTORY_REPO: "bauhaus-history",
          HISTORY_DAYS: String(days),
        } as HistoryEnv;

        const result = await recordHistory(env, now, bucket);

        const listed = new Set(head ? pendingDates(head.message) : []);
        const window = datesToRecord(now, null, days).filter((day) => after === null || day > after || listed.has(day));
        const expected = window.filter((day) => historyPaths(day).some(([key]) => objects.has(key)));
        expect(result.dates).toEqual(expected);
        expect(result.parent).toBe(head?.hash ?? null);
        // Storage is read for the window's days only, three objects each.
        expect(reads).toEqual(window.flatMap((day) => historyPaths(day).map(([key]) => key)));

        if (expected.length === 0) {
          expect(result.commit).toBeNull();
          expect(push).not.toHaveBeenCalled();
        } else {
          expect(result.commit).toMatch(/^[0-9a-f]{40}$/);
          expect(push).toHaveBeenCalledTimes(1);
        }
      }),
      runs(0.5),
    );
  });
});

describe("fuzz: history over many days", () => {
  // Days are published late, out of order or never; the cron runs zero to
  // three times a day and some pushes fail. After every successful run the
  // repo must hold every day inside the window that storage could serve at
  // that moment, from the first day the history started with; and no run may
  // read a day the repo already holds.
  const START = Date.UTC(2026, 10, 1);

  const schedule = fc.record({
    days: fc.integer({ min: 1, max: 6 }),
    span: fc.integer({ min: 2, max: 14 }),
    // For each of the first `span` days: published how many days late, or never.
    lateness: fc.array(
      fc.oneof(
        { weight: 3, arbitrary: fc.constant(0) },
        { weight: 2, arbitrary: fc.integer({ min: 1, max: 8 }) },
        { weight: 1, arbitrary: fc.constant(null) },
      ),
      { minLength: 14, maxLength: 14 },
    ),
    // How many runs each day (usually the one cron), and whether each run's push fails.
    runsPerDay: fc.array(fc.oneof({ weight: 4, arbitrary: fc.constant(1) }, { weight: 1, arbitrary: fc.integer({ min: 0, max: 3 }) }), {
      minLength: 22,
      maxLength: 22,
    }),
    failures: fc.array(fc.boolean(), { minLength: 66, maxLength: 66 }),
  });

  it("records every day it could see in its window, and never re-reads one it holds", { timeout: FUZZ_TIMEOUT }, async () => {
    await fc.assert(
      fc.asyncProperty(schedule, async ({ days, span, lateness, runsPerDay, failures }) => {
        const git = new GitServer();
        vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => git.receive(init.body as Uint8Array));
        const env = {
          HISTORY: { get: async () => git.repo() } as unknown as Artifacts,
          HISTORY_REPO: "bauhaus-history",
          HISTORY_DAYS: String(days),
        } as HistoryEnv;

        const dayOf = (n: number) => isoDay(START + n * DAY_MS);
        const publishedOn = new Map<string, number>();
        lateness.slice(0, span).forEach((late, n) => {
          if (late !== null) publishedOn.set(dayOf(n), n + late);
        });
        const held = () => new Set(Object.keys(git.files()).map((path) => path.slice(0, 10).replaceAll("/", "-")));
        let first: string | null = null;
        let run = 0;

        for (let today = 0; today < runsPerDay.length; today++) {
          for (let r = 0; r < runsPerDay[today]; r++) {
            const now = new Date(START + today * DAY_MS + (11 * 60 + 30 + r) * 60_000);
            const visible = (date: string) => (publishedOn.get(date) ?? Infinity) <= today;
            const before = held();
            const reads: string[] = [];
            const bucket = {
              get: async (key: string) => {
                const date = key.match(/(\d{4})\/(\d{2})\/(\d{2})/)!.slice(1).join("-");
                reads.push(date);
                return visible(date) ? { arrayBuffer: async () => new TextEncoder().encode(key).buffer } : null;
              },
            } as unknown as R2Bucket;
            if (failures[run++ % failures.length]) git.failNext = new Response("boom", { status: 500 });

            const ok = await recordHistory(env, now, bucket).then(() => true, () => false);

            for (const date of reads) expect(before.has(date)).toBe(false);
            if (!ok) continue;
            const after = held();
            first ??= [...after].sort()[0] ?? null;
            for (const date of datesToRecord(now, null, days)) {
              if (first !== null && date >= first && visible(date)) expect(after.has(date)).toBe(true);
            }
          }
        }
      }),
      // About 0.2 s a run (each push is decoded by the in-memory server).
      runs(0.05),
    );
  });
});
