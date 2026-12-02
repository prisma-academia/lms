import { z } from "zod";
import { prisma } from "@/lib/db/client";
import {
  acceptReport,
  coveredFraction,
  isWatched,
  normalizeRanges,
  sanitizeDuration,
} from "@/lib/media/watch-ranges";

/**
 * Applying a player's watch report to stored progress.
 *
 * Two homes, one rule:
 *  - library items (FILE lessons and the learner library) → LibraryProgress,
 *    keyed by item + learner, so watching in either place counts in both;
 *  - VIDEO_URL lessons (YouTube / Vimeo / direct links) → that lesson's
 *    LessonProgress row.
 *
 * `completed` is computed here from the merged ranges — the client can no
 * longer assert it. A row that was already completed stays completed:
 * completion is monotonic everywhere in the app.
 */

export const WatchReportBody = z.object({
  positionSeconds: z.number().min(0).max(7 * 24 * 3600),
  /** Media-time stretches actually played since the last acknowledged report. */
  ranges: z.array(z.tuple([z.number(), z.number()])).max(200).optional(),
  /** What the player measured. Used only when the server does not know the length. */
  durationSeconds: z.number().min(0).max(7 * 24 * 3600).nullable().optional(),
  /** The player cannot observe playback (embed blocked, API failed, file unplayable). */
  signalUnavailable: z.boolean().optional(),
  /** Legacy clients sent this; ignored — completion is derived from ranges. */
  completed: z.boolean().optional(),
  /** keepalive/beacon fallback where the header can't be set. */
  csrfToken: z.string().optional(),
});
export type WatchReport = z.infer<typeof WatchReportBody>;

export type WatchState = {
  positionSeconds: number;
  watchedSeconds: number;
  durationSeconds: number | null;
  coveredFraction: number;
  completed: boolean;
};

export async function recordLibraryWatch(params: {
  tenantId: string;
  clientId: string;
  itemId: string;
  /** Server-known length (set by the media-worker); null when unprocessed. */
  itemDurationSeconds: number | null;
  report: WatchReport;
}): Promise<WatchState> {
  const { tenantId, clientId, itemId, report } = params;
  const now = new Date();

  const existing = await prisma.libraryProgress.findUnique({
    where: { itemId_clientId: { itemId, clientId } },
    select: { watchedRangesJson: true, updatedAt: true, completed: true, tenantId: true },
  });

  const duration = params.itemDurationSeconds ?? sanitizeDuration(report.durationSeconds);
  const accepted = acceptReport({
    previous: normalizeRanges(existing?.watchedRangesJson),
    incoming: normalizeRanges(report.ranges ?? []),
    duration,
    elapsedSeconds: existing ? (now.getTime() - existing.updatedAt.getTime()) / 1000 : null,
  });
  const completed = (existing?.completed ?? false) || isWatched(accepted.watchedSeconds, duration);
  const position = Math.floor(report.positionSeconds);
  const watched = Math.floor(accepted.watchedSeconds);

  await prisma.libraryProgress.upsert({
    where: { itemId_clientId: { itemId, clientId } },
    create: {
      tenantId,
      itemId,
      clientId,
      positionSeconds: position,
      watchedRangesJson: accepted.ranges,
      watchedSeconds: watched,
      completed,
      lastViewedAt: now,
    },
    update: {
      positionSeconds: position,
      watchedRangesJson: accepted.ranges,
      watchedSeconds: watched,
      completed,
      lastViewedAt: now,
    },
    // tenantId selected for the tenant-scope guard, which checks returned rows.
    select: { tenantId: true },
  });

  return {
    positionSeconds: position,
    watchedSeconds: watched,
    durationSeconds: duration,
    coveredFraction: coveredFraction(watched, duration),
    completed,
  };
}

export async function recordLessonWatch(params: {
  tenantId: string;
  enrollmentId: string;
  lessonId: string;
  report: WatchReport;
}): Promise<WatchState & { signal: boolean }> {
  const { tenantId, enrollmentId, lessonId, report } = params;
  const now = new Date();

  const existing = await prisma.lessonProgress.findUnique({
    where: { enrollmentId_lessonId: { enrollmentId, lessonId } },
    select: {
      watchedRangesJson: true,
      mediaDurationSeconds: true,
      mediaUpdatedAt: true,
      mediaSignal: true,
      startedAt: true,
      completedAt: true,
      tenantId: true,
    },
  });

  // The provider's own length, from the first report that had one. Later
  // reports cannot shrink it (which would make a short watch look complete).
  const duration = existing?.mediaDurationSeconds ?? sanitizeDuration(report.durationSeconds);
  const since = existing?.mediaUpdatedAt ?? existing?.startedAt ?? null;
  const accepted = acceptReport({
    previous: normalizeRanges(existing?.watchedRangesJson),
    incoming: normalizeRanges(report.ranges ?? []),
    duration,
    elapsedSeconds: since ? (now.getTime() - since.getTime()) / 1000 : null,
  });
  const signal = (existing?.mediaSignal ?? true) && report.signalUnavailable !== true;
  const position = Math.floor(report.positionSeconds);
  const watched = Math.floor(accepted.watchedSeconds);

  const data = {
    positionSeconds: position,
    watchedRangesJson: accepted.ranges,
    watchedSeconds: watched,
    mediaDurationSeconds: duration,
    mediaSignal: signal,
    mediaUpdatedAt: now,
  };
  await prisma.lessonProgress.upsert({
    where: { enrollmentId_lessonId: { enrollmentId, lessonId } },
    // A report before the "open" landed still counts as opening the lesson.
    create: { tenantId, enrollmentId, lessonId, startedAt: now, completedAt: null, ...data },
    update: data,
    select: { tenantId: true },
  });

  return {
    positionSeconds: position,
    watchedSeconds: watched,
    durationSeconds: duration,
    coveredFraction: coveredFraction(watched, duration),
    completed: existing?.completedAt != null || isWatched(watched, duration),
    signal,
  };
}

/**
 * A FILE lesson's player said it cannot play or observe the media. Stored on
 * the lesson row (FILE progress itself lives on LibraryProgress) so the
 * completion check falls back to the dwell clock for this learner.
 */
export async function markLessonSignalUnavailable(params: {
  tenantId: string;
  enrollmentId: string;
  lessonId: string;
}): Promise<void> {
  const { tenantId, enrollmentId, lessonId } = params;
  await prisma.lessonProgress.upsert({
    where: { enrollmentId_lessonId: { enrollmentId, lessonId } },
    create: { tenantId, enrollmentId, lessonId, startedAt: new Date(), completedAt: null, mediaSignal: false },
    update: { mediaSignal: false },
    select: { tenantId: true },
  });
}
