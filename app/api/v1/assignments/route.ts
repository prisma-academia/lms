import { prisma } from "@/lib/db/client";
import { apiRoute } from "@/lib/api/v1/route";
import { page, pageArgs, sinceFilter } from "@/lib/api/v1/list";
import { AssignmentListQuery, assignmentOut } from "@/lib/api/v1/admin-schemas";
import { apiKeyActor } from "@/lib/courses/actor";
import { AssignmentCreateInput, createAssignment } from "@/lib/assignments/service";

/** GET /api/v1/assignments */
export const GET = apiRoute({ scope: "assignments:read" }, async (ctx) => {
  const q = ctx.query(AssignmentListQuery);
  const rows = await prisma.assignment.findMany({
    where: {
      tenantId: ctx.tenantId,
      ...sinceFilter(q, "updatedAt"),
      ...(q.course_id ? { courseId: q.course_id } : {}),
      ...(q.published === "true" ? { publishedAt: { not: null } } : q.published === "false" ? { publishedAt: null } : {}),
    },
    include: { _count: { select: { submissions: true } } },
    ...pageArgs(q, "updatedAt"),
  });
  return page(rows, q, assignmentOut);
});

/** POST /api/v1/assignments */
export const POST = apiRoute({ scope: "assignments:write" }, async (ctx) => {
  const body = ctx.json(AssignmentCreateInput);
  const assignment = await createAssignment(apiKeyActor(ctx), body);
  return { data: assignmentOut({ ...assignment, _count: { submissions: 0 } }), status: 201 };
});
