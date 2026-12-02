import { z } from "zod";
import { prisma } from "@/lib/db/client";
import { requireClientActor } from "@/lib/auth/guards";
import { ok } from "@/lib/api/respond";
import { handleError, DomainError } from "@/lib/api/errors";
import { requireCsrf } from "@/lib/api/csrf-guard";
import { isUnlocked } from "@/lib/courses/gating";
import { requiredDwellSeconds, mediaWatched } from "@/lib/courses/content-gate";
import { lessonAllowsDownload } from "@/lib/courses/lesson-access";
import { buildPlaybackUrls, signedAssetUrl, PLAYBACK_ITEM_SELECT } from "@/lib/media/playback";
import { lessonRequiresWatch } from "@/lib/media/media-gate";
import { isWatched } from "@/lib/media/watch-ranges";
import { recordLessonCompletion, recordLessonOpen } from "@/lib/courses/complete-lesson";
import { effectivePassMark, passingAttemptWhere } from "@/lib/assessments/pass-mark";
import {
  htmlLessonOutline,
  renderLessonHtml,
  textLessonOutline,
  type OutlineEntry,
  type RenderedLesson,
} from "@/lib/content/render-lesson";

const Body = z.object({
  lessonId: z.string().min(1),
  // Plain enum with a default rather than a discriminated union: the old
  // `{ lessonId }` body keeps working, so client and server ship independently.
  action: z.enum(["open", "complete"]).default("complete"),
});

/** Small grace window so a client countdown that finishes a tick early doesn't 409. */
const DWELL_GRACE_SECONDS = 2;

async function loadCourseForLearner(tenantId: string, slug: string) {
  const course = await prisma.course.findFirst({
    where: { tenantId, slug, status: "PUBLISHED" },
    include: {
      // Module titles for the lesson rail. Titles only: a group carries nothing
      // a learner who is not yet through the course should not see.
      lessonGroups: { orderBy: { sortOrder: "asc" }, select: { id: true, title: true } },
      lessons: {
        // sortOrder is not unique (defaults to 0) — the id tiebreak keeps this
        // order identical to lib/courses/gating.ts's orderLessons.
        orderBy: [{ sortOrder: "asc" }, { id: "asc" }],
        include: {
          libraryItem: {
            select: {
              ...PLAYBACK_ITEM_SELECT,
              title: true,
              description: true,
              sizeBytes: true,
              durationSeconds: true,
              width: true,
              height: true,
              peaksJson: true,
            },
          },
        },
      },
    },
  });
  if (!course) throw new DomainError(404, "not_found", "Course not found.");
  return course;
}

export async function GET(_request: Request, ctx: { params: Promise<{ slug: string }> }) {
  try {
    const actor = await requireClientActor();
    const { slug } = await ctx.params;

    const course = await loadCourseForLearner(actor.tenantId, slug);

    const enrollment = await prisma.enrollment.findUnique({
      where: { courseId_clientId: { courseId: course.id, clientId: actor.clientId } },
      include: {
        lessonProgress: {
          select: {
            lessonId: true,
            startedAt: true,
            completedAt: true,
            positionSeconds: true,
            watchedSeconds: true,
            mediaDurationSeconds: true,
            mediaSignal: true,
          },
        },
      },
    });
    if (!enrollment) throw new DomainError(403, "not_enrolled", "You are not enrolled in this course.");
    const progressByLesson = new Map(enrollment.lessonProgress.map((p) => [p.lessonId, p] as const));

    // Completion is `completedAt != null`, NOT row presence — rows now exist for
    // merely-opened lessons too.
    const completed = new Set(
      enrollment.lessonProgress.filter((p) => p.completedAt != null).map((p) => p.lessonId)
    );
    const startedAtByLesson = new Map(
      enrollment.lessonProgress.map((p) => [p.lessonId, p.startedAt] as const)
    );

    // Saved playback positions, so a learner who watched yesterday can resume —
    // and so the client-side media gate credits what they already watched.
    const libraryItemIds = course.lessons
      .map((l) => l.libraryItemId)
      .filter((id): id is string => typeof id === "string");
    const playback = libraryItemIds.length
      ? await prisma.libraryProgress.findMany({
          where: { itemId: { in: libraryItemIds }, clientId: actor.clientId },
          select: { itemId: true, positionSeconds: true, completed: true, watchedSeconds: true },
        })
      : [];
    const playbackByItem = new Map(playback.map((p) => [p.itemId, p] as const));

    const lessons = await Promise.all(course.lessons.map(async (l) => {
      // Via isUnlocked, not `index > frontier`: an already-completed lesson stays
      // accessible even when legacy out-of-order progress puts it past the frontier.
      const locked = !isUnlocked(course.lessons, completed, l.id);
      const base = {
        id: l.id,
        title: l.title,
        sortOrder: l.sortOrder,
        contentType: l.contentType,
        durationMin: l.durationMin,
        completed: completed.has(l.id),
        locked,
        groupId: l.groupId,
      };

      // A locked lesson must not ship its content. contentJson carries lesson
      // bodies, HTML and quizIds; assetUrl is a live S3 URL. Hiding these in the
      // UI alone would leave them one devtools tab away.
      if (locked) {
        return {
          ...base,
          contentJson: {},
          assetKey: null,
          libraryItemId: null,
          assetUrl: null,
          media: null,
          libraryItem: null,
          startedAt: null,
          requiredSeconds: 0,
          mediaProgress: null,
          requiresWatch: false,
          rendered: null,
          outline: [],
        };
      }

      // Reading lessons are prepared here rather than in the learner's browser:
      // HTML is sanitized, its own CSS scoped, and its headings given anchors.
      // The raw HTML is then left OUT of contentJson — the page has no use for
      // it, and sending both would double the largest part of the payload.
      const json = (l.contentJson ?? {}) as Record<string, unknown>;
      let contentJson: unknown = l.contentJson;
      let rendered: RenderedLesson | null = null;
      let outline: OutlineEntry[] = [];
      if (l.contentType === "HTML" && typeof json.html === "string" && json.html.trim()) {
        rendered = renderLessonHtml(json.html, l.id);
        outline = htmlLessonOutline(rendered.html);
        const { html: _html, ...rest } = json;
        void _html;
        contentJson = rest;
      } else if (l.contentType === "TEXT" && typeof json.body === "string") {
        outline = textLessonOutline(json.body);
      }

      // Signed, short-lived URLs only: library and lesson media are not
      // publicly readable. A FILE lesson's player refreshes them through
      // `media.refreshUrl` when they lapse (lib/media/playback.ts).
      const item = l.contentType === "FILE" ? l.libraryItem : null;
      const media = item
        ? await buildPlaybackUrls(item, {
            canDownload: lessonAllowsDownload(json, item),
            refreshUrl: `/api/client/lessons/${l.id}/playback`,
            progressUrl: `/api/client/lessons/${l.id}/progress`,
          })
        : null;
      const assetUrl = media
        ? media.playbackUrl
        : l.contentType === "FILE"
          ? await signedAssetUrl(l.assetKey)
          : null;
      const saved = l.libraryItemId ? playbackByItem.get(l.libraryItemId) : undefined;
      const lp = progressByLesson.get(l.id);
      const signal = lp?.mediaSignal ?? true;

      // What the media gate needs, in one shape for FILE and VIDEO_URL.
      const mediaProgress =
        l.contentType === "VIDEO_URL"
          ? lp
            ? {
                positionSeconds: lp.positionSeconds,
                watchedSeconds: lp.watchedSeconds,
                durationSeconds: lp.mediaDurationSeconds,
                completed: isWatched(lp.watchedSeconds, lp.mediaDurationSeconds),
                signal,
              }
            : null
          : item
            ? {
                positionSeconds: saved?.positionSeconds ?? 0,
                watchedSeconds: saved?.watchedSeconds ?? 0,
                durationSeconds: item.durationSeconds,
                completed: saved
                  ? mediaWatched(saved.watchedSeconds, item.durationSeconds, saved.completed)
                  : false,
                signal,
              }
            : null;

      return {
        ...base,
        contentJson,
        rendered,
        outline,
        assetKey: l.assetKey,
        libraryItemId: l.libraryItemId,
        assetUrl,
        media,
        startedAt: startedAtByLesson.get(l.id)?.toISOString() ?? null,
        requiredSeconds: requiredDwellSeconds(l),
        mediaProgress,
        requiresWatch: lessonRequiresWatch({
          contentType: l.contentType,
          contentJson: l.contentJson,
          libraryItem: item,
          signal,
        }),
        libraryItem: l.libraryItem
          ? {
              id: l.libraryItem.id,
              name: l.libraryItem.name,
              title: l.libraryItem.title,
              description: l.libraryItem.description,
              contentType: l.libraryItem.contentType,
              mediaKind: l.libraryItem.mediaKind,
              sizeBytes: Number(l.libraryItem.sizeBytes),
              durationSeconds: l.libraryItem.durationSeconds,
              width: l.libraryItem.width,
              height: l.libraryItem.height,
              peaks: Array.isArray(l.libraryItem.peaksJson)
                ? (l.libraryItem.peaksJson as number[])
                : null,
              posterUrl: media?.posterUrl ?? null,
              processingStatus: l.libraryItem.processingStatus,
            }
          : null,
      };
    }));

    return ok({
      course: { id: course.id, title: course.title, slug: course.slug },
      // Narrowed on purpose: the raw row carries the whole lessonProgress array.
      enrollment: {
        progressPercent: enrollment.progressPercent,
        completedAt: enrollment.completedAt,
      },
      groups: course.lessonGroups,
      lessons,
    });
  } catch (e) {
    return handleError(e);
  }
}

export async function POST(request: Request, ctx: { params: Promise<{ slug: string }> }) {
  try {
    await requireCsrf(request);
    const actor = await requireClientActor();
    const { slug } = await ctx.params;
    const { lessonId, action } = Body.parse(await request.json());

    const course = await loadCourseForLearner(actor.tenantId, slug);

    const enrollment = await prisma.enrollment.findUnique({
      where: { courseId_clientId: { courseId: course.id, clientId: actor.clientId } },
      include: { lessonProgress: { select: { lessonId: true, startedAt: true, completedAt: true } } },
    });
    if (!enrollment) throw new DomainError(403, "not_enrolled", "You are not enrolled in this course.");

    const lesson = course.lessons.find((l) => l.id === lessonId);
    if (!lesson) throw new DomainError(404, "not_found", "Lesson not found.");

    const completed = new Set(
      enrollment.lessonProgress.filter((p) => p.completedAt != null).map((p) => p.lessonId)
    );

    // Gate 1 — order. Applies to opening as well as completing, so a locked
    // lesson can't be "opened" to start its dwell clock early.
    if (!isUnlocked(course.lessons, completed, lessonId)) {
      throw new DomainError(409, "lesson_locked", "Finish the previous lesson first.");
    }

    if (action === "open") {
      const { startedAt } = await recordLessonOpen({
        tenantId: actor.tenantId,
        enrollmentId: enrollment.id,
        lessonId,
      });
      return ok({ startedAt, requiredSeconds: requiredDwellSeconds(lesson) });
    }

    // Already done — idempotent, and re-running the gates would be hostile to
    // anyone who completed this before the rules tightened.
    if (completed.has(lessonId)) {
      return ok({
        enrollment: {
          progressPercent: enrollment.progressPercent,
          completedAt: enrollment.completedAt,
        },
      });
    }

    await assertContentConsumed({
      tenantId: actor.tenantId,
      clientId: actor.clientId,
      enrollmentId: enrollment.id,
      lesson: { ...lesson, libraryItem: lesson.contentType === "FILE" ? lesson.libraryItem : null },
      startedAt: enrollment.lessonProgress.find((p) => p.lessonId === lessonId)?.startedAt ?? null,
    });

    const updated = await recordLessonCompletion({
      tenantId: actor.tenantId,
      clientId: actor.clientId,
      courseId: course.id,
      enrollment: { id: enrollment.id, completedAt: enrollment.completedAt },
      lessonId,
      totalLessons: course.lessons.length,
    });

    return ok({ enrollment: updated });
  } catch (e) {
    return handleError(e);
  }
}

type GateLesson = {
  id: string;
  contentType: string;
  contentJson: unknown;
  durationMin: number | null;
  requireDwell: boolean;
  libraryItemId: string | null;
  libraryItem: {
    durationSeconds: number | null;
    mediaKind: string;
    contentType: string;
    name: string;
    processingStatus: string;
    hlsMasterKey: string | null;
  } | null;
};

/**
 * The server half of the content gate.
 *
 * Only checks what it can actually verify: dwell (from `startedAt`, written by a
 * separate request), watched media (ranges merged server-side from the
 * player's reports — LibraryProgress for FILE, LessonProgress for VIDEO_URL),
 * and the quiz pass rule (from QuizAttempt rows). Scroll depth is unverifiable
 * and not checked here — see lib/courses/content-gate.ts.
 */
async function assertContentConsumed(params: {
  tenantId: string;
  clientId: string;
  enrollmentId: string;
  lesson: GateLesson;
  startedAt: Date | null;
}): Promise<void> {
  const { clientId, lesson, startedAt } = params;

  if (!startedAt) {
    throw new DomainError(409, "not_started", "Open the lesson before marking it complete.");
  }

  const required = requiredDwellSeconds({
    contentType: lesson.contentType as never,
    contentJson: lesson.contentJson,
    durationMin: lesson.durationMin,
    requireDwell: lesson.requireDwell,
  });
  const elapsed = (Date.now() - startedAt.getTime()) / 1000;
  if (elapsed + DWELL_GRACE_SECONDS < required) {
    throw new DomainError(409, "too_fast", "Spend a little more time with this lesson first.");
  }

  if (lesson.contentType === "QUIZ") {
    await assertQuizPassed(clientId, lesson.contentJson);
    return;
  }

  if (lesson.contentType === "EXAM") {
    await assertExamPassed(clientId, lesson.contentJson);
    return;
  }

  if (lesson.contentType !== "FILE" && lesson.contentType !== "VIDEO_URL") return;

  const lp = await prisma.lessonProgress.findUnique({
    where: { enrollmentId_lessonId: { enrollmentId: params.enrollmentId, lessonId: lesson.id } },
    select: { watchedSeconds: true, mediaDurationSeconds: true, mediaSignal: true, tenantId: true },
  });
  // Same rule the player shows (lib/media/media-gate.ts). A player that
  // reported it cannot observe playback leaves this lesson to dwell alone.
  const requiresWatch = lessonRequiresWatch({
    contentType: lesson.contentType,
    contentJson: lesson.contentJson,
    libraryItem: lesson.libraryItem,
    signal: lp?.mediaSignal ?? true,
  });
  if (!requiresWatch) return;

  let watched = false;
  if (lesson.contentType === "FILE" && lesson.libraryItemId && lesson.libraryItem) {
    const saved = await prisma.libraryProgress.findUnique({
      where: { itemId_clientId: { itemId: lesson.libraryItemId, clientId } },
      select: { watchedSeconds: true, completed: true, tenantId: true },
    });
    watched = saved
      ? mediaWatched(saved.watchedSeconds, lesson.libraryItem.durationSeconds, saved.completed)
      : false;
  } else if (lesson.contentType === "VIDEO_URL") {
    watched = lp ? isWatched(lp.watchedSeconds, lp.mediaDurationSeconds) : false;
  }
  if (!watched) {
    throw new DomainError(
      409,
      "not_watched",
      "Watch the video before marking this complete — skipped parts don't count."
    );
  }
}

/**
 * An EXAM lesson completes only on a passing result that has been RELEASED
 * and fully marked — an unreleased pass must not show itself by unlocking
 * the next lesson.
 */
async function assertExamPassed(clientId: string, contentJson: unknown): Promise<void> {
  const examId = (contentJson as { examId?: unknown } | null)?.examId;
  if (typeof examId !== "string" || !examId) {
    throw new DomainError(409, "exam_unconfigured", "This exam isn't set up yet — ask your instructor.");
  }
  const passing = await prisma.examAttempt.findFirst({
    where: { examId, candidate: { clientId }, passed: true, gradingStatus: "GRADED", releasedAt: { not: null } },
    select: { id: true },
  });
  if (!passing) throw new DomainError(409, "exam_not_passed", "Pass this exam to continue. Results count once they are released.");
}

/** A QUIZ lesson completes only once the learner has met the quiz's pass mark. */
async function assertQuizPassed(clientId: string, contentJson: unknown): Promise<void> {
  const quizId = (contentJson as { quizId?: unknown } | null)?.quizId;
  if (typeof quizId !== "string" || !quizId) {
    throw new DomainError(
      409,
      "quiz_unconfigured",
      "This quiz isn't set up yet — ask your instructor."
    );
  }

  const quiz = await prisma.quiz.findUnique({
    where: { id: quizId },
    select: { passingScore: true },
  });
  if (!quiz) {
    throw new DomainError(
      409,
      "quiz_unconfigured",
      "This quiz isn't set up yet — ask your instructor."
    );
  }
  const passMark = effectivePassMark(quiz.passingScore);

  // "Ever passed", not "latest attempt". Completion is monotonic everywhere
  // else in the app; making this gate non-monotonic would re-lock a learner who
  // retakes an already-passed quiz out of curiosity. `passingAttemptWhere` also
  // requires GRADED, which is what closes the essay loophole: an attempt whose
  // AI grading failed is scoreless, so provoking a grader outage unlocks nothing.
  const passing = await prisma.quizAttempt.findFirst({
    where: { quizId, clientId, ...passingAttemptWhere(passMark) },
    select: { id: true },
  });
  if (!passing) {
    throw new DomainError(
      409,
      "quiz_not_passed",
      passMark >= 100
        ? "Score 100% on this quiz to continue."
        : `Score ${passMark}% or more on this quiz to continue.`
    );
  }
}
