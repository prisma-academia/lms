import type { z } from "zod";
import type { lessonContentTypeSchema } from "@/lib/schemas/course-builder";
import { lessonPlainText, wordCount } from "@/lib/courses/lesson-text";
import { WATCH_COMPLETE_FRACTION, isWatched } from "@/lib/media/watch-ranges";

/**
 * How long a learner must have had a lesson open before "Mark complete" is
 * allowed, and what "consumed the content" means per content type.
 *
 * WHAT IS AND ISN'T REAL — read before extending this:
 *
 * Scroll depth cannot be proven server-side; that gate exists to stop an honest
 * learner from clicking through, and nothing more. What the server does verify:
 * lesson ORDER (from the LessonProgress set), DWELL (from
 * `LessonProgress.startedAt`, written by a separate request), the QUIZ pass
 * rule (from QuizAttempt rows), and WATCHED MEDIA — the share of the video
 * genuinely played, merged server-side from the player's watch reports and
 * rate-bounded against server time (lib/media/watch-ranges.ts). Which lessons
 * need watching is decided by lib/media/media-gate.ts on both sides.
 *
 * Therefore: do NOT add a `viewed: true` flag to the complete request. A
 * boolean the client sets is worth exactly nothing, and shipping one invites
 * the next reader to believe it means something.
 *
 * `requiredDwellSeconds` is imported by BOTH the client hook and the route
 * handler. Never reimplement it on one side — a button that enables and then
 * 409s is worse than a button that stays disabled.
 */

/** The AI builder's types plus EXAM, which only staff can place in a course. */
export type GateContentType = z.infer<typeof lessonContentTypeSchema> | "EXAM";

export type GateableLesson = {
  contentType: GateContentType;
  contentJson: unknown;
  durationMin: number | null;
  /**
   * Author's per-lesson opt-out of the dwell timer. Optional so callers that
   * predate the column keep compiling; `undefined` reads as "on", matching the
   * schema default. Only an explicit `false` turns the timer off.
   */
  requireDwell?: boolean | null;
};

/** Share of a media asset that must be genuinely watched. */
export const MEDIA_COMPLETE_FRACTION = WATCH_COMPLETE_FRACTION;

const MIN_DWELL_SECONDS = 15;
const MAX_TEXT_DWELL_SECONDS = 180;
const MAX_MEDIA_DWELL_SECONDS = 120;
/** ~240 wpm, a brisk but plausible reading pace. */
const WORDS_PER_SECOND = 4;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function requiredDwellSeconds(lesson: GateableLesson): number {
  // The author turned the timer off for this lesson. Every other gate still
  // applies — this drops the clock, not the requirement to consume the content.
  if (lesson.requireDwell === false) return 0;

  switch (lesson.contentType) {
    case "QUIZ":
    case "EXAM":
      // Passing is the gate; a timer on top would only punish fast learners.
      return 0;
    case "TEXT":
    case "HTML": {
      const words = wordCount(lessonPlainText(lesson.contentJson));
      // Scaled, not flat: 20s on a 3000-word lesson is theatre, 60s on one
      // paragraph is punishment.
      return Math.round(clamp(words / WORDS_PER_SECOND, MIN_DWELL_SECONDS, MAX_TEXT_DWELL_SECONDS));
    }
    case "VIDEO_URL":
    case "FILE": {
      // The media-progress gate does the real work here; dwell is just a floor.
      const seconds = (lesson.durationMin ?? 0) * 60 * 0.5;
      return Math.round(clamp(seconds, MIN_DWELL_SECONDS, MAX_MEDIA_DWELL_SECONDS));
    }
    default:
      return MIN_DWELL_SECONDS;
  }
}

/**
 * Whether saved progress counts as watched. `completed` is itself derived
 * server-side from watched ranges (and legacy rows stay credited: completion
 * is monotonic). A position alone proves nothing — seeking to the end is free.
 */
export function mediaWatched(
  watchedSeconds: number,
  durationSeconds: number | null,
  completed: boolean
): boolean {
  if (completed) return true;
  return isWatched(watchedSeconds, durationSeconds);
}
