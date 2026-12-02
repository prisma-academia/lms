import { prisma } from "@/lib/db/client";
import { requireClientActor } from "@/lib/auth/guards";
import { ok } from "@/lib/api/respond";
import { handleError, DomainError } from "@/lib/api/errors";
import { loadLearnerLesson, lessonAllowsDownload } from "@/lib/courses/lesson-access";
import { buildPlaybackUrls } from "@/lib/media/playback";

export const dynamic = "force-dynamic";

/**
 * A FILE lesson's media payload (same shape as the learner library's), with
 * fresh signed URLs. The course player gets this inline on load; the media
 * player calls it again (`refreshUrl`) when URLs expire mid-lesson and to poll
 * while a just-uploaded video is still processing.
 *
 * Access is enrolment + lesson order (loadLearnerLesson), not library grants.
 */
export async function GET(_request: Request, ctx: { params: Promise<{ lessonId: string }> }) {
  try {
    const actor = await requireClientActor();
    const { lessonId } = await ctx.params;
    const { lesson } = await loadLearnerLesson(actor, lessonId);

    const item = lesson.libraryItem;
    if (lesson.contentType !== "FILE" || !item) {
      throw new DomainError(404, "no_media", "This lesson has no media file.");
    }

    const canDownload = lessonAllowsDownload(lesson.contentJson, item);
    const [urls, saved] = await Promise.all([
      buildPlaybackUrls(item, {
        canDownload,
        refreshUrl: `/api/client/lessons/${lesson.id}/playback`,
        progressUrl: `/api/client/lessons/${lesson.id}/progress`,
      }),
      prisma.libraryProgress.findUnique({
        where: { itemId_clientId: { itemId: item.id, clientId: actor.clientId } },
        select: { positionSeconds: true, completed: true, watchedSeconds: true },
      }),
    ]);

    return ok({
      item: {
        id: item.id,
        name: item.name,
        title: item.title,
        description: item.description,
        mediaKind: item.mediaKind,
        contentType: item.contentType,
        sizeBytes: Number(item.sizeBytes),
        durationSeconds: item.durationSeconds,
        width: item.width,
        height: item.height,
        peaks: Array.isArray(item.peaksJson) ? (item.peaksJson as number[]) : null,
        folder: null,
        tags: [],
        isFree: true,
        priceCents: null,
        currency: null,
        createdAt: item.createdAt.toISOString(),
      },
      access: { state: "open", via: "course", canDownload },
      ...urls,
      progress: saved,
    });
  } catch (e) {
    return handleError(e);
  }
}
