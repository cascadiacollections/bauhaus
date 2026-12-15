/**
 * Daily Git history of published artwork, kept in a Cloudflare Artifacts repo.
 *
 * Release assets (src/storage.ts) hold the served objects; this commits each day's text records — metadata,
 * its signature, and the responsive manifest — so the publish history can be
 * cloned, diffed, and audited with plain Git. Images stay in releases: Artifacts caps
 * a repo at 1 GB, which a year of stylized variants would approach.
 *
 * Kept inside Artifacts' included allowance (10k operations, 1 GB a month):
 * each commit message records the newest date it covers, so a run reads one
 * log entry and only looks at later dates. A day with nothing new costs one
 * log call and a few storage reads; a day that records costs about eight Artifacts
 * operations. A failed run is caught up by the next, up to HISTORY_DAYS back.
 *
 * A day can be published after a later one (a failed generation re-run the
 * next morning). The commit that moves past such a gap lists the missing days
 * on a `Pending:` line, and later runs look at those days again until they
 * are recorded or leave the window, so the message stays the only state and
 * a gap costs one 404 per run, not a re-read of the days around it.
 */

import { commitFiles, readHead, type CommitResult } from "./git-commit";
import { objectBytes, storageFor, type StorageEnv } from "./storage";

export interface HistoryEnv extends StorageEnv {
  HISTORY: Artifacts;
  HISTORY_REPO: string;
  HISTORY_DAYS?: string;
}

const DEFAULT_DAYS = 7;

const AUTHOR = {
  name: "bauhaus",
  email: "bauhaus@cascadiacollections.com",
};

/** Storage (old R2) key → repository path for one date's text objects. */
export function historyPaths(date: string): Array<[r2Key: string, repoPath: string]> {
  const path = date.replaceAll("-", "/");
  return [
    [`metadata/${path}.json`, `${path}/metadata.json`],
    [`metadata/${path}.json.sig`, `${path}/metadata.json.sig`],
    [`manifests/${path}.json`, `${path}/manifest.json`],
  ];
}

/** The newest date a history commit covers, from its message, or null. */
export function recordedThrough(message: string | undefined): string | null {
  const match = message?.match(/^Record history through (\d{4}-\d{2}-\d{2})/);
  return match ? match[1] : null;
}

/** Dates on the head commit's `Pending:` line: days before its newest that were not published yet. */
export function pendingDates(message: string | undefined): string[] {
  const line = message?.match(/^Pending:((?: \d{4}-\d{2}-\d{2})+)$/m);
  return line ? line[1].trim().split(" ") : [];
}

/** The commit message for a history commit recording through `through`, with days still missing before it. */
export function historyMessage(through: string, pending: string[]): string {
  const message = `Record history through ${through}`;
  return pending.length > 0 ? `${message}\n\nPending: ${pending.join(" ")}` : message;
}

/** UTC dates after `after` (exclusive), at most `days` back from `now`, oldest first. */
export function datesToRecord(now: Date, after: string | null, days: number): string[] {
  const dates: string[] = [];
  for (let back = days - 1; back >= 0; back--) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - back));
    const date = d.toISOString().slice(0, 10);
    if (after === null || date > after) dates.push(date);
  }
  return dates;
}

export function historyDays(env: HistoryEnv): number {
  const days = Number(env.HISTORY_DAYS ?? DEFAULT_DAYS);
  if (!Number.isInteger(days) || days < 1) {
    throw new Error(`HISTORY_DAYS must be a positive integer, got ${env.HISTORY_DAYS}`);
  }
  return days;
}

export async function recordHistory(
  env: HistoryEnv,
  now: Date,
  bucket: R2Bucket = storageFor(env),
): Promise<CommitResult & { dates: string[] }> {
  const days = historyDays(env);
  using repo = await env.HISTORY.get(env.HISTORY_REPO);
  const head = await readHead(repo);
  const noChange = { commit: null, parent: head?.hash ?? null, dates: [] };

  const through = recordedThrough(head?.message);
  // Days at or before `through` were all recorded except the pending ones,
  // which are looked at again while they are inside the window.
  const window = datesToRecord(now, null, days);
  const pending = new Set(pendingDates(head?.message));
  const toCheck = window.filter((date) => through === null || date > through || pending.has(date));

  const files: Record<string, Uint8Array> = {};
  const dates: string[] = [];
  const missing: string[] = [];
  for (const date of toCheck) {
    let found = false;
    for (const [key, path] of historyPaths(date)) {
      const obj = await bucket.get(key);
      if (!obj) continue;
      files[path] = await objectBytes(obj);
      found = true;
    }
    if (found) dates.push(date);
    else missing.push(date);
  }
  if (dates.length === 0) return noChange;

  const newest = dates[dates.length - 1];
  const recorded = through !== null && through > newest ? through : newest;
  // Pending: a missing day between what was recorded before and what is now.
  // One after `recorded` needs no note (the next run looks there anyway), and
  // in an empty repo neither does one before the oldest day found, which is
  // before the history starts.
  const from = through ?? dates[0];
  const stillPending = missing.filter((date) => pending.has(date) || (date > from && date < recorded));
  const message = historyMessage(recorded, stillPending);
  const result = await commitFiles(repo, files, message, AUTHOR, { head });
  return { ...result, dates };
}
