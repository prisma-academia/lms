import { prisma } from "@/lib/db/client";
import { apiRoute } from "@/lib/api/v1/route";
import { DomainError } from "@/lib/api/errors";
import { assignmentOut } from "@/lib/api/v1/admin-schemas";
import { apiKeyActor } from "@/lib/courses/actor";
import { AssignmentPatchInput, deleteAssignment, updateAssignment } from "@/lib/assignments/service";

type P = { id: string };

/** GET /api/v1/assignments/{id} */
export const GET = apiRoute<P>({ scope: "assignments:read" }, async (ctx) => {
  const assignment = await prisma.assignment.findFirst({
    where: { id: ctx.params.id, tenantId: ctx.tenantId },
    include: { _count: { select: { submissions: true } } },
  });
  if (!assignment) throw new DomainError(404, "not_found", "Assignment not found.");
  return { data: assignmentOut(assignment) };
});

/** PATCH /api/v1/assignments/{id} */
export const PATCH = apiRoute<P>({ scope: "assignments:write" }, async (ctx) => {
  const body = ctx.json(AssignmentPatchInput);
  const assignment = await updateAssignment(apiKeyActor(ctx), ctx.params.id, body);
  return { data: assignmentOut(assignment) };
});

/** DELETE /api/v1/assignments/{id} — with its submissions and grades. */
export const DELETE = apiRoute<P>({ scope: "assignments:write" }, async (ctx) => {
  await deleteAssignment(apiKeyActor(ctx), ctx.params.id);
  return { data: { id: ctx.params.id, deleted: true } };
});
