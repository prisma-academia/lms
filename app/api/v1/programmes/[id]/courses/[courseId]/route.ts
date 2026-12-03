import { apiRoute } from "@/lib/api/v1/route";
import { apiKeyActor } from "@/lib/courses/actor";
import { removeProgrammeCourse } from "@/lib/programmes/service";

/** DELETE /api/v1/programmes/{id}/courses/{courseId} — the course itself is kept. */
export const DELETE = apiRoute<{ id: string; courseId: string }>({ scope: "programmes:write" }, async (ctx) => {
  const removed = await removeProgrammeCourse(apiKeyActor(ctx), ctx.params.id, ctx.params.courseId);
  return { data: { removed } };
});
