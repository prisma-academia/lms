import { prisma } from "@/lib/db/client";
import { apiRoute } from "@/lib/api/v1/route";
import * as out from "@/lib/api/v1/serialize";
import { lessonOut, moduleOut } from "@/lib/api/v1/content";
import { findCourse } from "@/lib/courses/service";

/** GET /api/v1/courses/{id}/full — the course, its modules and every lesson with content. */
export const GET = apiRoute<{ id: string }>({ scope: "courses:read" }, async (ctx) => {
  const course = await findCourse(ctx.tenantId, ctx.params.id);
  const [modules, lessons] = await Promise.all([
    prisma.lessonGroup.findMany({
      where: { tenantId: ctx.tenantId, courseId: course.id },
      orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
    }),
    prisma.lesson.findMany({
      where: { tenantId: ctx.tenantId, courseId: course.id },
      orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
    }),
  ]);
  return {
    data: {
      course: { ...out.course(course), thumbnailKey: course.thumbnailKey },
      modules: modules.map(moduleOut),
      lessons: lessons.map(lessonOut),
    },
  };
});
