import { apiRoute } from "@/lib/api/v1/route";
import { gradeResultOut } from "@/lib/api/v1/admin-schemas";
import { apiKeyActor } from "@/lib/courses/actor";
import { gradeSubmission, GradeInput } from "@/lib/assignments/service";

/** POST /api/v1/assignments/{id}/submissions/{submissionId}/grade — grade or re-grade; marks the submission GRADED. */
export const POST = apiRoute<{ id: string; submissionId: string }>({ scope: "assignments:write" }, async (ctx) => {
  const body = ctx.json(GradeInput);
  const grade = await gradeSubmission(apiKeyActor(ctx), ctx.params.submissionId, body, { assignmentId: ctx.params.id });
  return { data: gradeResultOut(grade) };
});
