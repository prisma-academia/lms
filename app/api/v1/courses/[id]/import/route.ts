import { apiRoute } from "@/lib/api/v1/route";
import { applyGeneratedCourse } from "@/lib/courses/apply-generated-course";
import { CourseImportBody } from "@/lib/api/v1/content";
import { findCourse } from "@/lib/courses/service";
import { audit } from "@/lib/auth/audit";

/** POST /api/v1/courses/{id}/import — write a whole course structure in one transaction. */
export const POST = apiRoute<{ id: string }>({ scope: "courses:write" }, async (ctx) => {
  const body = ctx.json(CourseImportBody);
  const course = await findCourse(ctx.tenantId, ctx.params.id);
  const created = await applyGeneratedCourse({
    tenantId: ctx.tenantId,
    courseId: course.id,
    courseTitle: course.title,
    generated: body.course,
    allowEssays: body.allowEssays,
  });
  await audit({
    ...ctx.auditActor,
    action: "course.import",
    targetType: "Course",
    targetId: course.id,
    after: created,
  });
  return { data: { created }, status: 201 };
});
