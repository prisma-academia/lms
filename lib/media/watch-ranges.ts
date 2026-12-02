/**
 * Watched-range bookkeeping for "did the learner actually watch this?".
 *
 * The player reports the stretches of media time it really played (a seek
 * starts a new stretch). The server merges them into a set of disjoint
 * [start, end] ranges and completion is the covered share of the duration —
 * so dragging the scrubber to the end proves nothing, while rewatching,
 * pausing and resuming tomorrow all count naturally.
 *
 * This is server-BOUNDED honesty, not DRM: a report can add at most
 * `elapsed × MAX_PLAYBACK_RATE + slack` seconds of new coverage, where
 * `elapsed` is measured on the server between reports. Forging a whole video
 * therefore takes as long as watching it at 2×.
 *
 * Pure and dependency-free: imported by the progress routes, the completion
 * gate, the client tracker and scripts/verify-watch-ranges.ts.
 */

export type WatchRange = [number, number];

/** Share of the duration that must be genuinely watched. */
export const WATCH_COMPLETE_FRACTION = 0.9;
/** Fastest playback rate the player offers; bounds how fast coverage can grow. */
export const MAX_PLAYBACK_RATE = 2;
/** Absorbs report latency and timer jitter. */
export const REPORT_SLACK_SECONDS = 5;
/** Allowance for a first report, which has no previous report to measure from. */
export const FIRST_REPORT_ALLOWANCE_SECONDS = 120;
/** Ranges closer than this are joined: frame-level gaps from timeupdate jitter. */
const JOIN_GAP_SECONDS = 0.75;
/** A pathological client cannot grow the stored array without bound. */
const MAX_STORED_RANGES = 400;

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/** Parse whatever is stored or posted into well-formed ranges. Never throws. */
export function normalizeRanges(input: unknown): WatchRange[] {
  if (!Array.isArray(input)) return [];
  const out: WatchRange[] = [];
  for (const r of input) {
    if (!Array.isArray(r) || r.length !== 2) continue;
    const a = Number(r[0]);
    const b = Number(r[1]);
    if (!Number.isFinite(a) || !Number.isFinite(b)) continue;
    const start = Math.max(0, Math.min(a, b));
    const end = Math.max(a, b);
    if (end - start <= 0) continue;
    out.push([start, end]);
  }
  return out;
}

/** Sorted, disjoint, joined across sub-second gaps. */
export function mergeRanges(ranges: readonly WatchRange[]): WatchRange[] {
  const sorted = ranges
    .filter(([s, e]) => e > s)
    .map(([s, e]) => [s, e] as WatchRange)
    .sort((x, y) => x[0] - y[0]);
  const out: WatchRange[] = [];
  for (const [s, e] of sorted) {
    const last = out[out.length - 1];
    if (last && s <= last[1] + JOIN_GAP_SECONDS) {
      last[1] = Math.max(last[1], e);
    } else {
      out.push([s, e]);
    }
  }
  return out.map(([s, e]) => [round2(s), round2(e)]);
}

/** Drop anything outside [0, duration]. A null duration clamps only at 0. */
export function clampRanges(ranges: readonly WatchRange[], duration: number | null): WatchRange[] {
  const max = duration != null && duration > 0 ? duration : Infinity;
  const out: WatchRange[] = [];
  for (const [s, e] of ranges) {
    const start = Math.max(0, s);
    const end = Math.min(max, e);
    if (end > start) out.push([start, end]);
  }
  return out;
}

export function coveredSeconds(ranges: readonly WatchRange[]): number {
  let total = 0;
  for (const [s, e] of mergeRanges(ranges)) total += e - s;
  return round2(total);
}

/** Parts of `incoming` not already inside `existing` (both merged). */
function subtract(incoming: WatchRange, existing: readonly WatchRange[]): WatchRange[] {
  let pieces: WatchRange[] = [incoming];
  for (const [xs, xe] of existing) {
    const next: WatchRange[] = [];
    for (const [s, e] of pieces) {
      if (xe <= s || xs >= e) {
        next.push([s, e]);
        continue;
      }
      if (xs > s) next.push([s, xs]);
      if (xe < e) next.push([xe, e]);
    }
    pieces = next;
    if (pieces.length === 0) break;
  }
  return pieces;
}

export type AcceptedReport = {
  ranges: WatchRange[];
  watchedSeconds: number;
  /** New coverage this report contributed after bounding. */
  addedSeconds: number;
  /** True when the report claimed more than the allowance and was cut. */
  trimmed: boolean;
};

/**
 * Fold one report into the stored ranges.
 *
 * `elapsedSeconds` is server-measured time since the previous accepted report
 * (null for the first). New coverage is admitted in media-time order until the
 * allowance runs out; the rest is dropped, not deferred — the player re-reports
 * still-unwatched time naturally as the learner keeps watching.
 */
export function acceptReport(params: {
  previous: readonly WatchRange[];
  incoming: readonly WatchRange[];
  duration: number | null;
  elapsedSeconds: number | null;
}): AcceptedReport {
  const previous = mergeRanges(clampRanges(params.previous, params.duration));
  const incoming = mergeRanges(clampRanges(params.incoming, params.duration));

  let allowance =
    params.elapsedSeconds == null
      ? FIRST_REPORT_ALLOWANCE_SECONDS
      : Math.max(0, params.elapsedSeconds) * MAX_PLAYBACK_RATE + REPORT_SLACK_SECONDS;

  const accepted: WatchRange[] = [];
  let added = 0;
  let trimmed = false;
  for (const r of incoming) {
    for (const [s, e] of subtract(r, previous)) {
      if (allowance <= 0) {
        trimmed = true;
        break;
      }
      const len = e - s;
      if (len <= allowance) {
        accepted.push([s, e]);
        allowance -= len;
        added += len;
      } else {
        accepted.push([s, s + allowance]);
        added += allowance;
        allowance = 0;
        trimmed = true;
      }
    }
  }

  let ranges = mergeRanges([...previous, ...accepted]);
  if (ranges.length > MAX_STORED_RANGES) {
    // Keep the longest stretches; tiny fragments are the least informative.
    ranges = mergeRanges(
      [...ranges].sort((a, b) => b[1] - b[0] - (a[1] - a[0])).slice(0, MAX_STORED_RANGES)
    );
  }
  return { ranges, watchedSeconds: coveredSeconds(ranges), addedSeconds: round2(added), trimmed };
}

export function coveredFraction(watchedSeconds: number, duration: number | null): number {
  if (!duration || duration <= 0) return 0;
  return Math.max(0, Math.min(1, watchedSeconds / duration));
}

/** The completion rule, shared by the client gate and the server check. */
export function isWatched(watchedSeconds: number, duration: number | null): boolean {
  if (!duration || duration <= 0) return false;
  return watchedSeconds >= duration * WATCH_COMPLETE_FRACTION;
}

/** Duration a provider reported, made safe to store. */
export function sanitizeDuration(value: unknown): number | null {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 1) return null;
  return Math.min(Math.round(n), 24 * 3600);
}
