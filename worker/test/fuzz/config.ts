/**
 * Shared fast-check configuration for the fuzz tests in this directory.
 *
 * `npm test` runs every property a bounded number of times from a fixed seed,
 * so CI is fast and a red run is reproducible. `npm run fuzz` (or the
 * environment variables below) raises the budget for a real hunt:
 *
 *   FUZZ_RUNS=20000   runs per property (default 200)
 *   FUZZ_SEED=random  a fresh seed per process (default: fixed)
 *   FUZZ_SEED=1234    replay the seed a failure report printed
 *
 * A failure prints the seed and the shrunk counterexample; pin the
 * counterexample as an ordinary test next to the property that found it.
 */

import * as fc from "fast-check";

// The worker's tsconfig only loads @cloudflare/workers-types; the tests run in
// Node, where this exists.
declare const process: { env: Record<string, string | undefined> };

const DEFAULT_RUNS = 200;
const DEFAULT_SEED = 0x0ba0_4a05;

function positiveInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive integer, got ${JSON.stringify(raw)}`);
  }
  return value;
}

function seed(): number {
  const raw = process.env.FUZZ_SEED;
  if (raw === undefined || raw === "") return DEFAULT_SEED;
  if (raw === "random") return Date.now() ^ Math.floor(Math.random() * 0x1_0000_0000);
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    throw new Error(`FUZZ_SEED must be an integer or "random", got ${JSON.stringify(raw)}`);
  }
  return value;
}

/** Runs per property. */
export const FUZZ_RUNS = positiveInt("FUZZ_RUNS", DEFAULT_RUNS);

/** The seed every property in this process starts from. */
export const FUZZ_SEED = seed();

fc.configureGlobal({
  seed: FUZZ_SEED,
  numRuns: FUZZ_RUNS,
  // Without this an arbitrary given maxLength: 5000 still stops near 10: the
  // default size is "small". Every length bound here is chosen to be reached.
  defaultSizeToMaxWhenMaxSpecified: true,
});

/**
 * Parameters for a property that is slower than the default budget assumes
 * (one that drives the whole Worker, or deflates and hashes): a fraction of
 * FUZZ_RUNS, never below 10.
 */
export function runs(fraction: number): { numRuns: number } {
  return { numRuns: Math.max(10, Math.round(FUZZ_RUNS * fraction)) };
}

/**
 * Vitest timeout for one fuzz test, in ms. Scales with the budget so a long
 * run is not cut off at Vitest's 5 s default. It is still a bound: a property
 * that stops making progress fails here.
 */
export const FUZZ_TIMEOUT = Math.max(30_000, FUZZ_RUNS * 50);

export { fc };
