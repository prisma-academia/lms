import { apiRoute } from "@/lib/api/v1/route";
import { DomainError } from "@/lib/api/errors";
import * as out from "@/lib/api/v1/serialize";
import { PublishBody } from "@/lib/api/v1/content";
import { courseReadiness, updateCourse } from "@/lib/courses/service";
import { apiKeyActor } from "@/lib/courses/actor";

/** POST /api/v1/courses/{id}/publish — refuses a course that is not ready unless forced. */
export const POST = apiRoute<{ id: string }>({ scope: "courses:write" }, async (ctx) => {
  const { force } = ctx.json(PublishBody);
  const readiness = await courseReadiness(ctx.tenantId, ctx.params.id);
  if (!readiness.ready && !force) {
    const errors = readiness.issues.filter((i) => i.severity === "error").map((i) => i.message);
    throw new DomainError(409, "not_ready", `The course is not ready to publish: ${errors.slice(0, 8).join(" · ")}`);
  }
  const course = await updateCourse(apiKeyActor(ctx), ctx.params.id, { status: "PUBLISHED" });
  return { data: { ...out.course(course), readiness } };
});
