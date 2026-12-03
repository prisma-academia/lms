import { prisma } from "@/lib/db/client";
import { apiRoute } from "@/lib/api/v1/route";
import { lessonOut, lessonServiceInput, LessonWrite } from "@/lib/api/v1/content";
import { createLesson, findCourse } from "@/lib/courses/service";
import { apiKeyActor } from "@/lib/courses/actor";

/** GET /api/v1/courses/{id}/lessons — every lesson with its content, in order. */
export const GET = apiRoute<{ id: string }>({ scope: "courses:read" }, async (ctx) => {
  await findCourse(ctx.tenantId, ctx.params.id);
  const rows = await prisma.lesson.findMany({
    where: { tenantId: ctx.tenantId, courseId: ctx.params.id },
    orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
  });
  return { data: rows.map(lessonOut) };
});

/** POST /api/v1/courses/{id}/lessons — HTML is sanitized on save. */
export const POST = apiRoute<{ id: string }>({ scope: "courses:write" }, async (ctx) => {
  const body = ctx.json(LessonWrite);
  const lesson = await createLesson(
    apiKeyActor(ctx),
    ctx.params.id,
    { ...lessonServiceInput(body), title: body.title },
    { sanitize: true }
  );
  return { data: lessonOut(lesson), status: 201 };
});
