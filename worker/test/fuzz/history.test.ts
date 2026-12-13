/**
 * Fuzzing the daily history job's date arithmetic and its run as a whole.
 *
 * The inputs are the clock, a deployment variable, the previous commit's
 * message and whatever storage holds. The run must record exactly the
 * published days it has not recorded yet, read nothing outside its window,
 * and do nothing at all when there is nothing new.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

import { datesToRecord, historyDays, historyPaths, recordedThrough, recordHistory, type HistoryEnv } from "../../src/history";
import { isCalendarDate, locateKey } from "../../src/storage";
import { fc, FUZZ_TIMEOUT, runs } from "./config";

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
  it("datesToRecord is the run of days after `after`, ending today, at most `days` long", () => {
    fc.assert(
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

  it("recordedThrough reads back the date a commit message was written with, and nothing else", () => {
    fc.assert(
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

  it("historyDays is a positive integer or a described error", () => {
    fc.assert(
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

  it("historyPaths names objects storage can serve and paths a commit accepts", () => {
    fc.assert(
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
        headMessage: fc.constantFrom<"recorded" | "other" | "empty">("recorded", "recorded", "other", "empty"),
        // Which of the last 14 days are published, and with which of their three objects.
        published: fc.array(fc.tuple(fc.integer({ min: 0, max: 13 }), fc.subarray([0, 1, 2], { minLength: 1 })), { maxLength: 8 }),
      }),
    );

    await fc.assert(
      fc.asyncProperty(scenario, async ({ now, days, recorded, headMessage, published }) => {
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
          headMessage === "recorded" && recorded !== null ? `Record history through ${recorded}` : "Initial commit";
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

        const window = datesToRecord(now, after, days);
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
