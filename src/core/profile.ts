/* Modified from Patch Trompe by the Potemkin contributors; see NOTICE and PROVENANCE.md. */
/**
 * Wall-clock stage profiler for the local pipeline (projection, atlas baking, KTX2 packing, …).
 *
 * Off by default: `stage()` then costs one boolean check. Turn it on with `profiling(true)` (the page API's
 * `trompe.timings({ enable: true })`, or `globalThis.POTEMKIN_PROFILE = true` before load) and read the per-stage
 * totals with `timings()`. GPU work is asynchronous, so a GPU stage's time lands where its readback syncs; the
 * stages are named so that the sum over a run still adds up to its wall clock.
 */

export interface StageTiming {
  /** Total wall-clock milliseconds spent inside the stage (nested stages are counted in their parents too). */
  ms: number;
  /** How many times the stage ran. */
  count: number;
  /** The slowest single run, ms. */
  max: number;
}

const totals = new Map<string, StageTiming>();
let enabled = typeof globalThis !== 'undefined' && !!(globalThis as { POTEMKIN_PROFILE?: boolean }).POTEMKIN_PROFILE;
const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

/** Turn stage timing on or off; returns the new state. */
export function profiling(on?: boolean): boolean {
  if (on !== undefined) enabled = on;
  return enabled;
}

/** Add `ms` to stage `name` (for timings measured by hand, e.g. across an `await`). */
export function record(name: string, ms: number) {
  if (!enabled) return;
  const t = totals.get(name);
  if (t) { t.ms += ms; t.count++; if (ms > t.max) t.max = ms; }
  else totals.set(name, { ms, count: 1, max: ms });
}

/** Run `fn` as stage `name`. Synchronous work only; use `stageAsync` for promises. */
export function stage<T>(name: string, fn: () => T): T {
  if (!enabled) return fn();
  const t0 = now();
  try {
    return fn();
  } finally {
    record(name, now() - t0);
  }
}

/** Await `fn()` as stage `name`. */
export async function stageAsync<T>(name: string, fn: () => Promise<T>): Promise<T> {
  if (!enabled) return fn();
  const t0 = now();
  try {
    return await fn();
  } finally {
    record(name, now() - t0);
  }
}

/** The per-stage totals so far, slowest first. */
export function timings(): Record<string, StageTiming> {
  const out: Record<string, StageTiming> = {};
  for (const [k, v] of [...totals].sort((a, b) => b[1].ms - a[1].ms)) out[k] = { ms: +v.ms.toFixed(2), count: v.count, max: +v.max.toFixed(2) };
  return out;
}

export function resetTimings() {
  totals.clear();
}
