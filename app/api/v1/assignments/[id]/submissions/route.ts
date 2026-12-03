import { prisma } from "@/lib/db/client";
import { apiRoute } from "@/lib/api/v1/route";
import { page, pageArgs, sinceFilter } from "@/lib/api/v1/list";
import { SubmissionListQuery, submissionOut } from "@/lib/api/v1/admin-schemas";
import { findAssignment } from "@/lib/assignments/service";

/** GET /api/v1/assignments/{id}/submissions — `updated_since` filters on the last change. */
export const GET = apiRoute<{ id: string }>({ scope: "assignments:read" }, async (ctx) => {
  const q = ctx.query(SubmissionListQuery);
  await findAssignment(ctx.tenantId, ctx.params.id);
  const rows = await prisma.submission.findMany({
    where: {
      tenantId: ctx.tenantId,
      assignmentId: ctx.params.id,
      ...sinceFilter(q, "updatedAt"),
      ...(q.status ? { status: q.status } : {}),
      ...(q.learner_id ? { clientId: q.learner_id } : {}),
    },
    include: { grade: { select: { points: true, maxPoints: true, feedback: true, gradedAt: true } } },
    ...pageArgs(q, "updatedAt"),
  });
  return page(rows, q, submissionOut);
});
