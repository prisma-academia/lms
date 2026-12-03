import { apiRoute } from "@/lib/api/v1/route";
import * as out from "@/lib/api/v1/serialize";
import { updateCourse } from "@/lib/courses/service";
import { apiKeyActor } from "@/lib/courses/actor";

/** POST /api/v1/courses/{id}/unpublish — back to DRAFT; enrolled learners keep their progress. */
export const POST = apiRoute<{ id: string }>({ scope: "courses:write" }, async (ctx) => {
  const course = await updateCourse(apiKeyActor(ctx), ctx.params.id, { status: "DRAFT" });
  return { data: out.course(course) };
});
