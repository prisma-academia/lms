import { CourseApiPatch } from "@/lib/api/v1/content";
import { deleteCourse, updateCourse } from "@/lib/courses/service";
import { apiKeyActor } from "@/lib/courses/actor";
import { prisma } from "@/lib/db/client";
import { apiRoute } from "@/lib/api/v1/route";
import { DomainError } from "@/lib/api/errors";
import * as out from "@/lib/api/v1/serialize";

/** GET /api/v1/courses/{id} — the course with its lesson outline (no lesson content). */
export const GET = apiRoute<{ id: string }>({ scope: "courses:read" }, async (ctx) => {
  const course = await prisma.course.findFirst({ where: { id: ctx.params.id, tenantId: ctx.tenantId } });
  if (!course) throw new DomainError(404, "not_found", "Course not found.");
  const [sections, lessons] = await Promise.all([
    prisma.lessonGroup.findMany({
      where: { tenantId: ctx.tenantId, courseId: course.id },
      orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
      select: { id: true, title: true, parentId: true, sortOrder: true },
    }),
    prisma.lesson.findMany({
      where: { tenantId: ctx.tenantId, courseId: course.id },
      orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
      select: { id: true, title: true, sortOrder: true, contentType: true, durationMin: true, groupId: true },
    }),
  ]);
  return {
    data: {
      ...out.course(course),
      outline: {
        sections,
        lessons: lessons.map((l) => ({ id: l.id, title: l.title, sortOrder: l.sortOrder, contentType: l.contentType, durationMin: l.durationMin, sectionId: l.groupId })),
      },
    },
  };
});

/**
 * PATCH /api/v1/courses/{id} — details, price, visibility, thumbnail. Use
 * /publish and /unpublish to change status (publish checks readiness).
 */
export const PATCH = apiRoute<{ id: string }>({ scope: "courses:write" }, async (ctx) => {
  const body = ctx.json(CourseApiPatch);
  if (body.thumbnailKey && !body.thumbnailKey.startsWith(`tenants/${ctx.tenantId}/courses/${ctx.params.id}/course_thumbnail-`)) {
    throw new DomainError(400, "invalid_thumbnail_key", "Use the key returned by POST /courses/{id}/thumbnail.");
  }
  const course = await updateCourse(apiKeyActor(ctx), ctx.params.id, body);
  return { data: out.course(course) };
});

/** DELETE /api/v1/courses/{id} — deletes the course with its lessons and learner progress. */
export const DELETE = apiRoute<{ id: string }>({ scope: "courses:write" }, async (ctx) => {
  await deleteCourse(apiKeyActor(ctx), ctx.params.id);
  return { data: { id: ctx.params.id, deleted: true } };
});
