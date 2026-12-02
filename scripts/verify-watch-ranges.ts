/**
 * Watched-range invariants (lib/media/watch-ranges.ts).
 *
 * These numbers decide whether "Mark complete" unlocks for a video lesson, so a
 * bug is either a learner locked out after watching, or completion handed to
 * someone who dragged the scrubber. Pure — runs in a second.
 *
 *   npm run verify:watch-ranges
 */
import {
  acceptReport,
  clampRanges,
  coveredSeconds,
  isWatched,
  mergeRanges,
  normalizeRanges,
  sanitizeDuration,
  FIRST_REPORT_ALLOWANCE_SECONDS,
} from "../lib/media/watch-ranges";

let failed = 0;
function check(label: string, actual: unknown, expected: unknown) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  const ok = a === e;
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${ok ? "" : `\n      got  ${a}\n      want ${e}`}`);
}

check("overlapping and touching stretches merge", mergeRanges([[10, 20], [0, 5], [19, 30], [5.5, 8]]), [[0, 8], [10, 30]]);
check("sub-second timeupdate gaps join", mergeRanges([[0, 10], [10.5, 20]]), [[0, 20]]);
check("real gaps stay gaps", mergeRanges([[0, 10], [12, 20]]), [[0, 10], [12, 20]]);
check("covered seconds count overlaps once", coveredSeconds([[0, 60], [30, 90], [100, 110]]), 100);
check("ranges are clamped to the duration", clampRanges([[-5, 10], [90, 200]], 100), [[0, 10], [90, 100]]);
check(
  "garbage input is dropped, reversed pairs are fixed",
  normalizeRanges([[5, 1], ["x", 2], [3], null, [1, 1], [0, 4]]),
  [[1, 5], [0, 4]]
);

// --- the anti-scrub property --------------------------------------------------

// A learner opens a 10-minute video and drags to the end: the player reports a
// couple of seconds watched at 0 and a couple at the end. Nothing in between.
const scrubbed = acceptReport({ previous: [], incoming: [[0, 2], [598, 600]], duration: 600, elapsedSeconds: 20 });
check("dragging to the end covers only what actually played", scrubbed.watchedSeconds, 4);
check("…which is not watched", isWatched(scrubbed.watchedSeconds, 600), false);

// --- rate bounding --------------------------------------------------------------

const forged = acceptReport({ previous: [], incoming: [[0, 600]], duration: 600, elapsedSeconds: 15 });
check("a forged 'watched it all' after 15 s is cut to 15×2+5 s", forged.watchedSeconds, 35);
check("…and flagged as trimmed", forged.trimmed, true);

const firstReport = acceptReport({ previous: [], incoming: [[0, 600]], duration: 600, elapsedSeconds: null });
check("a first report with no clock is capped at the first-report allowance", firstReport.watchedSeconds, FIRST_REPORT_ALLOWANCE_SECONDS);

const doubleSpeed = acceptReport({ previous: [[0, 100]], incoming: [[100, 130]], duration: 600, elapsedSeconds: 15 });
check("2× playback (30 s of video in 15 s) is fully credited", doubleSpeed.watchedSeconds, 130);

const rewatch = acceptReport({ previous: [[0, 300]], incoming: [[100, 400]], duration: 600, elapsedSeconds: 60 });
check("rewatching costs no allowance: only new seconds count", [rewatch.addedSeconds, rewatch.watchedSeconds], [100, 400]);

// --- honest viewing reaches completion ---------------------------------------------

let ranges: [number, number][] = [];
let total = 0;
for (let t = 0; t < 600; t += 15) {
  const r = acceptReport({ previous: ranges, incoming: [[t, t + 15]], duration: 600, elapsedSeconds: total === 0 ? null : 15 });
  ranges = r.ranges;
  total = r.watchedSeconds;
}
check("watching straight through in 15 s reports covers the whole video", total, 600);
check("…and completes", isWatched(total, 600), true);
check("the stored array stays one range", ranges, [[0, 600]]);

check("90% is the line", [isWatched(540, 600), isWatched(539, 600)], [true, false]);
check("no duration, no completion", isWatched(999, null), false);

check(
  "provider durations are sanitised",
  [sanitizeDuration(183.6), sanitizeDuration(0), sanitizeDuration("abc"), sanitizeDuration(10 ** 9)],
  [184, null, null, 86400]
);

if (failed) {
  console.error(`\n${failed} watch-range check(s) failed.`);
  process.exit(1);
}
console.log("\nAll watch-range checks passed.");
