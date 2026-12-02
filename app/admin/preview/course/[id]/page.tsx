import { notFound } from "next/navigation";
import { requireTenantPage } from "@/lib/auth/page-guards";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { prisma } from "@/lib/db/client";
import { orderLessons } from "@/lib/courses/gating";
import { requiredDwellSeconds } from "@/lib/courses/content-gate";
import { buildPlaybackUrls, signedAssetUrl, PLAYBACK_ITEM_SELECT } from "@/lib/media/playback";
import { resolveMediaKind } from "@/lib/media/kind";
import { parseVideoUrl } from "@/lib/media/video-embed";
import { lessonRequiresWatch } from "@/lib/media/media-gate";
import { PreviewBanner } from "@/components/preview-banner";
import { CoursePreview, type PreviewLesson } from "@/components/course/course-preview";

/**
 * A course as a learner meets it, viewable by an admin who is not enrolled.
 *
 * Why not just look at `/courses/<slug>/learn`? That route needs a CLIENT
 * session and an Enrollment row, so an admin cannot open it at all — checking a
 * course today means creating a throwaway learner and enrolling them. This
 * renders the same lesson bodies through the same content components, with the
 * gating state shown rather than enforced: the point is to inspect what has been
 * built, not to simulate progressing through it.
 */
export const dynamic = "force-dynamic";

export default async function CoursePreviewPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ lesson?: string }>;
}) {
  const actor = await requireTenantPage(PERMISSIONS.TENANT_COURSES_READ.key);
  const { id } = await params;
  const { lesson: lessonParam } = await searchParams;

  const course = await prisma.course.findFirst({
    where: { id, tenantId: actor.tenantId },
    include: {
      lessons: {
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
              createdAt: true,
            },
          },
        },
      },
      lessonGroups: { orderBy: { sortOrder: "asc" }, select: { id: true, title: true } },
    },
  });
  if (!course) notFound();

  const groupTitles = new Map(course.lessonGroups.map((g) => [g.id, g.title]));

  const lessons: PreviewLesson[] = await Promise.all(orderLessons(course.lessons).map(async (l) => {
    const item = l.contentType === "FILE" ? l.libraryItem : null;
    const kind = item ? resolveMediaKind(item) : null;
    // Signed like the learner's (library media is not publicly readable), with
    // no progress endpoint: a staff preview must not write learner progress.
    const urls = item
      ? await buildPlaybackUrls(item, {
          canDownload: true,
          refreshUrl: `/api/tenant/library/${item.id}/preview`,
          progressUrl: null,
        })
      : null;
    return {
    id: l.id,
    title: l.title,
    contentType: l.contentType,
    contentJson: (l.contentJson ?? {}) as Record<string, unknown>,
    durationMin: l.durationMin,
    groupTitle: l.groupId ? groupTitles.get(l.groupId) ?? null : null,
    // Shown as information, not enforced — an admin previewing a course should
    // be able to open lesson 9 without completing the eight before it.
    requiredSeconds: requiredDwellSeconds(l),
    requireDwell: l.requireDwell,
    assetUrl: urls ? urls.playbackUrl : l.contentType === "FILE" ? await signedAssetUrl(l.assetKey) : null,
    // Resolved, so a generically-typed upload previews in the viewer learners get.
    mediaKind: kind,
    fileName: l.libraryItem?.name ?? null,
    media:
      item && urls && (kind === "VIDEO" || kind === "AUDIO")
        ? {
            item: {
              id: item.id,
              name: item.name,
              title: item.title,
              description: item.description,
              contentType: item.contentType,
              mediaKind: kind,
              sizeBytes: Number(item.sizeBytes),
              durationSeconds: item.durationSeconds,
              width: item.width,
              height: item.height,
              peaks: Array.isArray(item.peaksJson) ? (item.peaksJson as number[]) : null,
              tags: [],
              folder: null,
              isFree: true,
              priceCents: null,
              currency: null,
              createdAt: item.createdAt.toISOString(),
            },
            access: { state: "open", via: "admin", canDownload: true },
            ...urls,
          }
        : null,
    watchNote: watchNote(l.contentType, l.contentJson, item),
  };
  }));

  function watchNote(
    contentType: string,
    contentJson: unknown,
    item: Parameters<typeof lessonRequiresWatch>[0]["libraryItem"]
  ): string | null {
    if (contentType !== "VIDEO_URL" && !(contentType === "FILE" && item)) return null;
    if (lessonRequiresWatch({ contentType, contentJson, libraryItem: item, signal: true })) {
      return "Learners must watch about 90% of the video — skipped parts don't count.";
    }
    if (contentType === "VIDEO_URL") {
      const url = (contentJson as { url?: unknown } | null)?.url;
      return typeof url === "string" && parseVideoUrl(url) ? "Playback can't be tracked: completes on the timer." : null;
    }
    return item && item.processingStatus !== "READY"
      ? "Video is still being prepared: until it's ready, this lesson completes on the timer."
      : null;
  }

  const selected =
    lessons.find((l) => l.id === lessonParam)?.id ?? lessons[0]?.id ?? null;

  return (
    <>
      <PreviewBanner
        label={
          course.status === "PUBLISHED"
            ? "Learner preview — this course is published"
            : `Learner preview — this course is ${course.status.toLowerCase()} and learners cannot see it yet`
        }
        tone={course.status === "PUBLISHED" ? "info" : "warning"}
      />
      <CoursePreview
        courseId={course.id}
        courseTitle={course.title}
        courseDescription={course.description}
        lessons={lessons}
        selectedId={selected}
      />
    </>
  );
}
