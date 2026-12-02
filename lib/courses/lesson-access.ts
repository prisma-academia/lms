import { prisma } from "@/lib/db/client";
import { DomainError } from "@/lib/api/errors";
import { isUnlocked } from "@/lib/courses/gating";
import { PLAYBACK_ITEM_SELECT } from "@/lib/media/playback";
import { resolveMediaKind } from "@/lib/media/kind";

/**
 * Load one lesson for a learner, enforcing what the course player enforces:
 * the course is published, the learner is enrolled, and the lesson is
 * unlocked (lesson order). Lesson-scoped endpoints — playback URLs, watch
 * reports — use this so a locked lesson's media cannot be fetched or "watched"
 * ahead of the gate.
 *
 * Attaching a library item to a lesson creates no library grant, so lesson
 * media is authorised HERE (by enrolment), never by lib/library/access.ts.
 */
export async function loadLearnerLesson(actor: { tenantId: string; clientId: string }, lessonId: string) {
  const lesson = await prisma.lesson.findFirst({
    where: { id: lessonId, tenantId: actor.tenantId },
    select: {
      id: true,
      courseId: true,
      title: true,
      contentType: true,
      contentJson: true,
      assetKey: true,
      libraryItemId: true,
      course: { select: { status: true } },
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
          createdAt: true,
        },
      },
    },
  });
  if (!lesson || lesson.course.status !== "PUBLISHED") {
    throw new DomainError(404, "not_found", "Lesson not found.");
  }

  const enrollment = await prisma.enrollment.findUnique({
    where: { courseId_clientId: { courseId: lesson.courseId, clientId: actor.clientId } },
    select: { id: true, lessonProgress: { select: { lessonId: true, completedAt: true } } },
  });
  if (!enrollment) throw new DomainError(403, "not_enrolled", "You are not enrolled in this course.");

  // Same ordering as the course player (sortOrder, then id) — see gating.ts.
  const ordered = await prisma.lesson.findMany({
    where: { courseId: lesson.courseId },
    orderBy: [{ sortOrder: "asc" }, { id: "asc" }],
    select: { id: true },
  });
  const completed = new Set(
    enrollment.lessonProgress.filter((p) => p.completedAt != null).map((p) => p.lessonId)
  );
  if (!isUnlocked(ordered, completed, lessonId)) {
    throw new DomainError(409, "lesson_locked", "Finish the previous lesson first.");
  }

  return { lesson, enrollmentId: enrollment.id };
}

/**
 * Download right for a FILE lesson. Video and audio are watched in place, so
 * saving them is off unless the author allowed it. Anything without an inline
 * viewer (a .docx, a .zip) can ONLY be used by downloading it, so it always
 * may be — otherwise the lesson would offer nothing at all.
 */
export function lessonAllowsDownload(
  contentJson: unknown,
  item?: { mediaKind: string; contentType: string; name: string } | null
): boolean {
  if ((contentJson as { allowDownload?: unknown } | null)?.allowDownload === true) return true;
  if (!item) return true;
  const kind = resolveMediaKind(item);
  return kind !== "VIDEO" && kind !== "AUDIO";
}
