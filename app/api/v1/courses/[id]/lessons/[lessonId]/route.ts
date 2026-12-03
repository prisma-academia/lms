import { apiRoute } from "@/lib/api/v1/route";
import { lessonOut, lessonServiceInput, LessonPatch } from "@/lib/api/v1/content";
import { deleteLesson, findLesson, updateLesson } from "@/lib/courses/service";
import { apiKeyActor } from "@/lib/courses/actor";

type P = { id: string; lessonId: string };

/** GET /api/v1/courses/{id}/lessons/{lessonId} */
export const GET = apiRoute<P>({ scope: "courses:read" }, async (ctx) => {
  return { data: lessonOut(await findLesson(ctx.tenantId, ctx.params.id, ctx.params.lessonId)) };
});

/** PATCH /api/v1/courses/{id}/lessons/{lessonId} — `content` replaces the stored content. */
export const PATCH = apiRoute<P>({ scope: "courses:write" }, async (ctx) => {
  const body = ctx.json(LessonPatch);
  const lesson = await updateLesson(apiKeyActor(ctx), ctx.params.id, ctx.params.lessonId, lessonServiceInput(body), { sanitize: true });
  return { data: lessonOut(lesson) };
});

/** DELETE /api/v1/courses/{id}/lessons/{lessonId} — also deletes learners' progress on it. */
export const DELETE = apiRoute<P>({ scope: "courses:write" }, async (ctx) => {
  await deleteLesson(apiKeyActor(ctx), ctx.params.id, ctx.params.lessonId);
  return { data: { id: ctx.params.lessonId, deleted: true } };
});
