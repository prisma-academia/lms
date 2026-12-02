import { requireClientActor } from "@/lib/auth/guards";
import { ok } from "@/lib/api/respond";
import { handleError, DomainError } from "@/lib/api/errors";
import { requireCsrfHeaderOrBody } from "@/lib/api/csrf-guard";
import { loadLearnerLesson } from "@/lib/courses/lesson-access";
import {
  WatchReportBody,
  markLessonSignalUnavailable,
  recordLessonWatch,
  recordLibraryWatch,
} from "@/lib/media/progress";

/**
 * Watch reports for a lesson's media (see lib/media/watch-ranges.ts).
 *
 *  - FILE lessons write the item's LibraryProgress (shared with the library),
 *    authorised by enrolment rather than library grants — attaching an item
 *    to a lesson grants nothing in the library, which is why lesson progress
 *    used to 403 here.
 *  - VIDEO_URL lessons write the lesson's own LessonProgress.
 *
 * PUT from the player; POST is accepted too because unload-time reports may
 * arrive as beacons, which can only POST.
 */
async function handle(request: Request, ctx: { params: Promise<{ lessonId: string }> }) {
  try {
    const report = WatchReportBody.parse(await request.json());
    await requireCsrfHeaderOrBody(request, report.csrfToken);
    const actor = await requireClientActor();
    const { lessonId } = await ctx.params;
    const { lesson, enrollmentId } = await loadLearnerLesson(actor, lessonId);

    if (lesson.contentType === "VIDEO_URL") {
      const state = await recordLessonWatch({ tenantId: actor.tenantId, enrollmentId, lessonId, report });
      return ok(state);
    }

    if (lesson.contentType === "FILE" && lesson.libraryItem) {
      if (report.signalUnavailable) {
        await markLessonSignalUnavailable({ tenantId: actor.tenantId, enrollmentId, lessonId });
      }
      const state = await recordLibraryWatch({
        tenantId: actor.tenantId,
        clientId: actor.clientId,
        itemId: lesson.libraryItem.id,
        itemDurationSeconds: lesson.libraryItem.durationSeconds,
        report,
      });
      return ok({ ...state, signal: !report.signalUnavailable });
    }

    throw new DomainError(400, "no_media", "This lesson has no media to track.");
  } catch (e) {
    return handleError(e);
  }
}

export const PUT = handle;
export const POST = handle;
